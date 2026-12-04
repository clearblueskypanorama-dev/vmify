import { parseSync } from 'oxc-parser';
import { asNode, asNodes, type AstNode } from '../../ir/ast.js';
import type { JsExpr, JsStmt, SymId } from '../../js-ast/nodes.js';

/**
 * Transitional arm bridge (`V2-3b-1`).
 *
 * The legacy register emitter stores each scalar handler as a small JS string.
 * Rather than hand-copying ~80 handler bodies (and risking a semantic drift
 * during the migration), V2-3b-1 parses those bodies once at build time and
 * converts them into the hygienic `JsAst`. The emitter then prints them through
 * the v2 printer. `V2-3b-2`/`V2-6` replace the source bodies with native JsAst
 * definitions and delete this bridge together with `runtime/emit/*`.
 */

interface ArmScope {
  resolve(name: string): JsExpr;
  declare(name: string): SymId;
}

function unsupported(kind: string): never {
  throw new RangeError(`arm bridge: unsupported ${kind}`);
}

function isNode(value: unknown): value is AstNode {
  return asNode(value) !== undefined;
}

function nameOf(node: AstNode): string {
  if (node.type !== 'Identifier' || typeof node.name !== 'string') {
    return unsupported(`binding pattern ${node.type}`);
  }
  return node.name;
}

function statementsOf(node: unknown): AstNode[] {
  const block = asNode(node);
  if (block?.type === 'BlockStatement') return asNodes(block.body);
  return block === undefined ? [] : [block];
}

function literalValue(node: AstNode): JsExpr {
  const value = node.value;
  if (typeof value === 'bigint') return { kind: 'lit', value };
  const raw = typeof node.raw === 'string' ? node.raw : '';
  if (raw.endsWith('n') && raw.length > 1) {
    return { kind: 'lit', value: BigInt(raw.slice(0, -1)) };
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return { kind: 'lit', value };
  }
  return unsupported(`literal ${String(value)}`);
}

function binaryOp(operator: string): string {
  switch (operator) {
    case '+':
    case '-':
    case '*':
    case '/':
    case '%':
    case '**':
    case '&':
    case '|':
    case '^':
    case '<<':
    case '>>':
    case '>>>':
    case '<':
    case '<=':
    case '>':
    case '>=':
    case '==':
    case '!=':
    case '===':
    case '!==':
    case '&&':
    case '||':
    case '??':
    case 'in':
    case 'instanceof':
      return operator;
    default:
      return unsupported(`binary operator ${operator}`);
  }
}

function assignmentOp(operator: string): {
  readonly op: '=' | '+=' | '-=' | '|=' | '^=' | '??=';
  readonly fallback?: string;
} {
  switch (operator) {
    case '=':
    case '+=':
    case '-=':
    case '|=':
    case '^=':
    case '??=':
      return { op: operator };
    case '*=':
    case '/=':
    case '%=':
    case '&=':
    case '<<=':
    case '>>=':
    case '>>>=':
      return { op: '=', fallback: operator.slice(0, -1) };
    default:
      return unsupported(`assignment operator ${operator}`);
  }
}

class Converter {
  private readonly locals = new Map<string, SymId>();

  constructor(
    private readonly helpers: ReadonlyMap<string, SymId>,
    private readonly fresh: () => SymId,
    private readonly onHelper?: (name: string) => void,
  ) {}

  private declare(name: string): SymId {
    const sym = this.fresh();
    this.locals.set(name, sym);
    return sym;
  }

  private identifier(name: string): JsExpr {
    if (name === 'undefined') return { kind: 'lit', value: undefined };
    const local = this.locals.get(name);
    if (local !== undefined) return { kind: 'id', sym: local };
    const helper = this.helpers.get(name);
    if (helper !== undefined) {
      this.onHelper?.(name);
      return { kind: 'id', sym: helper };
    }
    if (name.startsWith('_')) return unsupported(`unmapped runtime helper ${name}`);
    return { kind: 'global', name };
  }

  statement(node: AstNode): JsStmt[] {
    switch (node.type) {
      case 'VariableDeclaration': {
        const kind = node.kind === 'var' ? 'let' : node.kind === 'let' ? 'let' : 'const';
        const bindings: { sym: SymId; init?: JsExpr }[] = [];
        for (const raw of asNodes(node.declarations)) {
          const id = asNode(raw.id);
          if (id === undefined) return unsupported('variable declarator');
          const sym = this.declare(nameOf(id));
          const initNode = asNode(raw.init);
          bindings.push(
            initNode === undefined
              ? { sym }
              : { sym, init: this.expression(initNode) },
          );
        }
        return [{ kind: 'decl', declKind: kind, bindings }];
      }
      case 'ExpressionStatement': {
        const expr = asNode(node.expression);
        return expr === undefined ? [] : [{ kind: 'expr', expr: this.expression(expr) }];
      }
      case 'BlockStatement':
        return [{ kind: 'block', stmts: asNodes(node.body).flatMap((child) => this.statement(child)) }];
      case 'IfStatement': {
        const test = asNode(node.test);
        if (test === undefined) return unsupported('if test');
        const cons = statementsOf(node.consequent);
        const alt = asNode(node.alternate);
        return [
          {
            kind: 'if',
            test: this.expression(test),
            cons: cons.flatMap((child) => this.statement(child)),
            ...(alt === undefined
              ? {}
              : { alt: statementsOf(alt).flatMap((child) => this.statement(child)) }),
          },
        ];
      }
      case 'ForStatement': {
        const init = asNode(node.init);
        if (init?.type !== 'VariableDeclaration') {
          return unsupported('for statement without a let initializer');
        }
        const declarators = asNodes(init.declarations);
        if (declarators.length !== 1) return unsupported('for statement with multiple bindings');
        const declarator = declarators[0]!;
        const id = asNode(declarator.id);
        if (id === undefined) return unsupported('for binding');
        const sym = this.declare(nameOf(id));
        const initNode = asNode(declarator.init);
        if (initNode === undefined) return unsupported('for binding without initializer');
        const test = asNode(node.test);
        const update = asNode(node.update);
        if (test === undefined || update === undefined) {
          return unsupported('for statement without test/update');
        }
        return [
          {
            kind: 'for_range',
            iterSym: sym,
            init: this.expression(initNode),
            test: this.expression(test),
            step: this.expression(update),
            body: statementsOf(node.body).flatMap((child) => this.statement(child)),
          },
        ];
      }
      case 'WhileStatement': {
        const test = asNode(node.test);
        if (test === undefined) return unsupported('while test');
        return [
          {
            kind: 'while',
            test: this.expression(test),
            body: statementsOf(node.body).flatMap((child) => this.statement(child)),
          },
        ];
      }
      case 'ReturnStatement': {
        const arg = asNode(node.argument);
        return [arg === undefined ? { kind: 'return' } : { kind: 'return', arg: this.expression(arg) }];
      }
      case 'ThrowStatement': {
        const arg = asNode(node.argument);
        return arg === undefined ? unsupported('throw without a value') : [{ kind: 'throw', arg: this.expression(arg) }];
      }
      case 'BreakStatement':
        return [{ kind: 'break' }];
      case 'ContinueStatement':
        return [{ kind: 'continue' }];
      case 'EmptyStatement':
        return [];
      default:
        return unsupported(`statement ${node.type}`);
    }
  }

  expression(node: AstNode): JsExpr {
    switch (node.type) {
      case 'Identifier':
        return this.identifier(nameOf(node));
      case 'Literal':
        return literalValue(node);
      case 'ThisExpression':
        return { kind: 'global', name: 'this' };
      case 'ParenthesizedExpression': {
        const inner = asNode(node.expression);
        return inner === undefined ? unsupported('empty parens') : this.expression(inner);
      }
      case 'BinaryExpression': {
        const left = asNode(node.left);
        const right = asNode(node.right);
        if (left === undefined || right === undefined) return unsupported('binary operands');
        return {
          kind: 'bin',
          op: binaryOp(String(node.operator)),
          left: this.expression(left),
          right: this.expression(right),
        };
      }
      case 'LogicalExpression': {
        const left = asNode(node.left);
        const right = asNode(node.right);
        if (left === undefined || right === undefined) return unsupported('logical operands');
        return {
          kind: 'bin',
          op: binaryOp(String(node.operator)),
          left: this.expression(left),
          right: this.expression(right),
        };
      }
      case 'UnaryExpression': {
        const arg = asNode(node.argument);
        if (arg === undefined) return unsupported('unary operand');
        const operator = String(node.operator);
        if (!['!', '~', '+', '-', 'typeof', 'void'].includes(operator)) {
          return unsupported(`unary operator ${operator}`);
        }
        return {
          kind: 'unary',
          op: operator as '!' | '~' | '+' | '-' | 'typeof' | 'void',
          arg: this.expression(arg),
        };
      }
      case 'ConditionalExpression': {
        const test = asNode(node.test);
        const cons = asNode(node.consequent);
        const alt = asNode(node.alternate);
        if (test === undefined || cons === undefined || alt === undefined) {
          return unsupported('conditional operands');
        }
        return {
          kind: 'cond',
          test: this.expression(test),
          cons: this.expression(cons),
          alt: this.expression(alt),
        };
      }
      case 'AssignmentExpression': {
        const target = asNode(node.left);
        const value = asNode(node.right);
        if (target === undefined || value === undefined) return unsupported('assignment operands');
        const spec = assignmentOp(String(node.operator));
        const left = this.expression(target);
        const right = this.expression(value);
        return spec.fallback === undefined
          ? { kind: 'assign', op: spec.op, target: left, value: right }
          : {
              kind: 'assign',
              op: '=',
              target: left,
              value: { kind: 'bin', op: spec.fallback, left, right },
            };
      }
      case 'UpdateExpression': {
        const arg = asNode(node.argument);
        if (arg === undefined) return unsupported('update operand');
        const target = this.expression(arg);
        const step = String(node.operator) === '++' ? '+' : '-';
        return {
          kind: 'assign',
          op: '=',
          target,
          value: { kind: 'bin', op: step, left: target, right: { kind: 'lit', value: 1 } },
        };
      }
      case 'CallExpression': {
        const callee = asNode(node.callee);
        if (callee === undefined) return unsupported('call callee');
        return {
          kind: 'call',
          callee: this.expression(callee),
          args: asNodes(node.arguments).map((arg) => this.expression(arg)),
        };
      }
      case 'NewExpression': {
        const callee = asNode(node.callee);
        if (callee === undefined) return unsupported('new callee');
        return {
          kind: 'new',
          callee: this.expression(callee),
          args: asNodes(node.arguments).map((arg) => this.expression(arg)),
        };
      }
      case 'MemberExpression': {
        const object = asNode(node.object);
        if (object === undefined) return unsupported('member object');
        const obj = this.expression(object);
        if (node.computed === true) {
          const property = asNode(node.property);
          if (property === undefined) return unsupported('computed member');
          return { kind: 'index', obj, index: this.expression(property) };
        }
        const property = asNode(node.property);
        if (property?.type !== 'Identifier' || typeof property.name !== 'string') {
          return unsupported('static member name');
        }
        return { kind: 'raw_prop', obj, prop: property.name };
      }
      case 'ArrayExpression': {
        const elements: JsExpr[] = [];
        for (const entry of asNodes(node.elements)) {
          elements.push(this.expression(entry));
        }
        return { kind: 'array', elements };
      }
      case 'ObjectExpression': {
        const props: { key: string; value: JsExpr }[] = [];
        for (const raw of asNodes(node.properties)) {
          if (raw.type !== 'Property' || raw.computed === true) {
            return unsupported('object property');
          }
          const keyNode = asNode(raw.key);
          if (keyNode === undefined) return unsupported('object key');
          const key =
            keyNode.type === 'Identifier'
              ? nameOf(keyNode)
              : keyNode.type === 'Literal'
                ? String(keyNode.value)
                : unsupported(`object key ${keyNode.type}`);
          const value = asNode(raw.value);
          if (value === undefined) return unsupported('object value');
          props.push({ key, value: this.expression(value) });
        }
        return { kind: 'object', props };
      }
      case 'SequenceExpression': {
        return {
          kind: 'seq',
          exprs: asNodes(node.expressions).map((entry) => this.expression(entry)),
        };
      }
      case 'ChainExpression': {
        const inner = asNode(node.expression);
        return inner === undefined ? unsupported('chain expression') : this.expression(inner);
      }
      default:
        return unsupported(`expression ${node.type}`);
    }
  }
}

/**
 * Parses one legacy handler body into statements. The body is wrapped in a
 * `while (true)` so its `break` statements are syntactically valid; the loop is
 * then discarded and the breaks target the emitted `switch` arm instead.
 */
export function parseArmBody(
  body: string,
  helpers: ReadonlyMap<string, SymId>,
  fresh: () => SymId,
  onHelper?: (name: string) => void,
): readonly JsStmt[] {
  const source = `function __arm() { while (true) { ${body} } }`;
  const parsed = parseSync('arm.js', source, {
    sourceType: 'script',
    preserveParens: false,
  });
  const error = parsed.errors[0];
  if (error !== undefined) {
    throw new SyntaxError(`arm bridge could not parse a handler: ${error.message}`);
  }
  const program = asNode(parsed.program);
  const declaration = asNodes(program?.body)[0];
  if (declaration === undefined) return unsupported('empty arm program');
  const fnBody = asNode(declaration.body);
  const whileNode = asNodes(fnBody?.body)[0];
  if (whileNode === undefined) return unsupported('empty arm wrapper');
  const whileBody = asNode(whileNode.body);
  if (whileBody === undefined) return unsupported('empty arm body');
  const converter = new Converter(helpers, fresh, onHelper);
  return asNodes(whileBody.body).flatMap((statement) => converter.statement(statement));
}

/** Exposed for tests that want to inspect one legacy handler body. */
export function armSource(body: string): string {
  return `function __arm() { while (true) { ${body} } }`;
}

/** Type guard used by the emitter when filtering used opcodes. */
export function isArmNode(value: unknown): value is AstNode {
  return isNode(value);
}
