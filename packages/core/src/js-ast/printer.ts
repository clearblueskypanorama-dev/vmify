import type { JsExpr, JsStmt } from './nodes.js';
import {
  PREC,
  binPrecedence,
  isRightAssociative,
  precedenceOf,
} from './precedence.js';

/**
 * Deterministic JS printer (`V2-1`). Parentheses come from the precedence
 * table, not from callers; identifiers come from the symbol arena.
 */

export interface NameResolver {
  nameOf(sym: import('./nodes.js').SymId): string;
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function isIdentifier(name: string): boolean {
  return IDENTIFIER.test(name);
}

function propertyKey(key: string): string {
  if (isIdentifier(key) && key !== '__proto__') return key;
  return `[${JSON.stringify(key)}]`;
}

interface ExprContext {
  readonly parentPrec: number;
  /** `right` means an equal-precedence child needs parentheses. */
  readonly equal: 'left' | 'right';
  readonly parentOp?: string;
}

function wrapped(text: string, prec: number, ctx: ExprContext | undefined): string {
  if (ctx === undefined) return text;
  if (prec < ctx.parentPrec) return `(${text})`;
  if (prec === ctx.parentPrec && ctx.equal === 'right') return `(${text})`;
  return text;
}

function numberLiteral(value: number): string {
  if (Object.is(value, -0)) return '-0';
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return 'Infinity';
  if (value === -Infinity) return '-Infinity';
  return String(value);
}

function literal(expr: Extract<JsExpr, { kind: 'lit' }>): string {
  const value = expr.value;
  if (value === undefined) return 'void 0';
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (typeof value === 'number') return numberLiteral(value);
  return value ? 'true' : 'false';
}

function memberObject(expr: JsExpr, names: NameResolver): string {
  const text = expression(expr, names, { parentPrec: PREC.call, equal: 'left' });
  return expr.kind === 'lit' && typeof expr.value === 'number' ? `(${text})` : text;
}

function expression(expr: JsExpr, names: NameResolver, ctx?: ExprContext): string {
  switch (expr.kind) {
    case 'id':
      return wrapped(names.nameOf(expr.sym), PREC.primary, ctx);
    case 'global':
      if (!isIdentifier(expr.name)) {
        throw new RangeError(`invalid global name ${expr.name}`);
      }
      return wrapped(expr.name, PREC.primary, ctx);
    case 'lit':
      return wrapped(literal(expr), PREC.primary, ctx);
    case 'regexp':
      return wrapped(`/${expr.pattern}/${expr.flags}`, PREC.primary, ctx);
    case 'array': {
      const items = expr.elements.map((item) => expression(item, names, {
        parentPrec: PREC.assign,
        equal: 'left',
      }));
      return wrapped(`[${items.join(', ')}]`, PREC.primary, ctx);
    }
    case 'object': {
      if (expr.props.length === 0) return wrapped('{}', PREC.primary, ctx);
      const props = expr.props.map((prop) => {
        const value = expression(prop.value, names, {
          parentPrec: PREC.assign,
          equal: 'left',
        });
        return `${propertyKey(prop.key)}: ${value}`;
      });
      return wrapped(`{ ${props.join(', ')} }`, PREC.primary, ctx);
    }
    case 'raw_prop': {
      const obj = memberObject(expr.obj, names);
      if (!isIdentifier(expr.prop) || expr.prop === '__proto__') {
        return wrapped(`${obj}[${JSON.stringify(expr.prop)}]`, PREC.call, ctx);
      }
      return wrapped(`${obj}.${expr.prop}`, PREC.call, ctx);
    }
    case 'index': {
      const obj = memberObject(expr.obj, names);
      const index = expression(expr.index, names, {
        parentPrec: PREC.assign,
        equal: 'left',
      });
      return wrapped(`${obj}[${index}]`, PREC.call, ctx);
    }
    case 'unary': {
      const arg = expression(expr.arg, names, { parentPrec: PREC.unary, equal: 'left' });
      const word = expr.op === 'typeof' || expr.op === 'void';
      let text: string;
      if (word) {
        text = `${expr.op} ${arg}`;
      } else if ((expr.op === '-' && arg.startsWith('-')) || (expr.op === '+' && arg.startsWith('+'))) {
        text = `${expr.op} ${arg}`;
      } else {
        text = `${expr.op}${arg}`;
      }
      return wrapped(text, PREC.unary, ctx);
    }
    case 'bin': {
      const prec = binPrecedence(expr.op);
      const rightAssoc = isRightAssociative(expr.op);
      const left = expression(expr.left, names, {
        parentPrec: prec,
        equal: rightAssoc ? 'right' : 'left',
        parentOp: expr.op,
      });
      let right = expression(expr.right, names, {
        parentPrec: prec,
        equal: rightAssoc ? 'left' : 'right',
        parentOp: expr.op,
      });
      if (expr.op === '??' && expr.right.kind === 'bin' && (expr.right.op === '||' || expr.right.op === '&&')) {
        right = `(${right})`;
      }
      const leftText =
        expr.op === '**' && expr.left.kind === 'unary' ? `(${left})` : left;
      return wrapped(`${leftText} ${expr.op} ${right}`, prec, ctx);
    }
    case 'cond': {
      const test = expression(expr.test, names, {
        parentPrec: PREC.cond,
        equal: 'right',
      });
      const cons = expression(expr.cons, names, {
        parentPrec: PREC.assign,
        equal: 'left',
      });
      const alt = expression(expr.alt, names, {
        parentPrec: PREC.assign,
        equal: 'left',
      });
      return wrapped(`${test} ? ${cons} : ${alt}`, PREC.cond, ctx);
    }
    case 'assign': {
      const target = expression(expr.target, names, {
        parentPrec: PREC.assign,
        equal: 'right',
      });
      const value = expression(expr.value, names, {
        parentPrec: PREC.assign,
        equal: 'left',
      });
      return wrapped(`${target} ${expr.op} ${value}`, PREC.assign, ctx);
    }
    case 'call': {
      const callee = expression(expr.callee, names, {
        parentPrec: PREC.call,
        equal: 'left',
      });
      const args = expr.args.map((arg) =>
        expression(arg, names, { parentPrec: PREC.assign, equal: 'left' }),
      );
      return wrapped(`${callee}(${args.join(', ')})`, PREC.call, ctx);
    }
    case 'new': {
      const callee = expression(expr.callee, names, {
        parentPrec: PREC.call,
        equal: 'right',
      });
      const args = expr.args.map((arg) =>
        expression(arg, names, { parentPrec: PREC.assign, equal: 'left' }),
      );
      return wrapped(`new ${callee}(${args.join(', ')})`, PREC.call, ctx);
    }
    case 'fn': {
      const params = [
        ...expr.params.map((param) => names.nameOf(param)),
        ...(expr.rest === undefined ? [] : [`...${names.nameOf(expr.rest)}`]),
      ];
      const rendered = params.join(', ');
      const body = expr.body.length === 0 ? '' : `\n${printStatements(expr.body, names, 1)}\n`;
      if (expr.isArrow === true) {
        const head =
          params.length === 1 && expr.rest === undefined ? params[0]! : `(${rendered})`;
        if (expr.body.length === 1 && expr.body[0]!.kind === 'return' && expr.body[0]!.arg !== undefined) {
          return `${head} => ${expression(expr.body[0]!.arg, names, { parentPrec: PREC.assign, equal: 'left' })}`;
        }
        return `${head} => {${body}}`;
      }
      const star = expr.isGenerator === true ? '*' : '';
      const name = expr.name === undefined ? '' : ` ${expr.name}`;
      return wrapped(`function${name}${star}(${rendered}) {${body}}`, PREC.assign, ctx);
    }
    case 'seq': {
      const parts = expr.exprs.map((item) =>
        expression(item, names, { parentPrec: PREC.assign, equal: 'left' }),
      );
      return wrapped(parts.join(', '), PREC.seq, ctx);
    }
  }
}

function statementNeedsParens(expr: JsExpr): boolean {
  return expr.kind === 'fn' || expr.kind === 'object' || expr.kind === 'seq';
}

function printBlock(stmts: readonly JsStmt[], names: NameResolver, depth: number): string {
  const body = printStatements(stmts, names, depth + 1);
  const indent = '  '.repeat(depth);
  const close = '  '.repeat(depth);
  return body.length === 0 ? '{}' : `{\n${body}\n${close}}`;
}

export function printStatements(
  stmts: readonly JsStmt[],
  names: NameResolver,
  depth = 0,
): string {
  const indent = '  '.repeat(depth);
  const lines: string[] = [];
  for (const stmt of stmts) {
    switch (stmt.kind) {
      case 'decl': {
        const declKind = stmt.bindings.every((binding) => binding.init !== undefined)
          ? stmt.declKind
          : 'let';
        const bindings = stmt.bindings
          .map((binding) => {
            const name = names.nameOf(binding.sym);
            if (binding.init === undefined) return name;
            return `${name} = ${expression(binding.init, names, { parentPrec: PREC.assign, equal: 'left' })}`;
          })
          .join(', ');
        lines.push(`${indent}${declKind} ${bindings};`);
        break;
      }
      case 'expr': {
        const text = expression(stmt.expr, names, { parentPrec: 0, equal: 'left' });
        lines.push(`${indent}${statementNeedsParens(stmt.expr) ? `(${text})` : text};`);
        break;
      }
      case 'fn_decl': {
        const params = [
          ...stmt.params.map((param) => names.nameOf(param)),
          ...(stmt.rest === undefined ? [] : [`...${names.nameOf(stmt.rest)}`]),
        ].join(', ');
        lines.push(`${indent}function ${stmt.name}(${params}) ${printBlock(stmt.body, names, depth)}`);
        break;
      }
      case 'block':
        lines.push(`${indent}${printBlock(stmt.stmts, names, depth)}`);
        break;
      case 'if': {
        const test = expression(stmt.test, names, { parentPrec: 0, equal: 'left' });
        lines.push(`${indent}if (${test}) ${printBlock(stmt.cons, names, depth)}`);
        if (stmt.alt !== undefined) {
          lines.push(`${indent}else ${printBlock(stmt.alt, names, depth)}`);
        }
        break;
      }
      case 'for_inf':
        lines.push(`${indent}for (;;) ${printBlock(stmt.body, names, depth)}`);
        break;
      case 'for_range': {
        const iter = names.nameOf(stmt.iterSym);
        const init = expression(stmt.init, names, { parentPrec: PREC.assign, equal: 'left' });
        const test = expression(stmt.test, names, { parentPrec: 0, equal: 'left' });
        const step = expression(stmt.step, names, { parentPrec: 0, equal: 'left' });
        lines.push(`${indent}for (let ${iter} = ${init}; ${test}; ${step}) ${printBlock(stmt.body, names, depth)}`);
        break;
      }
      case 'while': {
        const test = expression(stmt.test, names, { parentPrec: 0, equal: 'left' });
        lines.push(`${indent}while (${test}) ${printBlock(stmt.body, names, depth)}`);
        break;
      }
      case 'switch': {
        const disc = expression(stmt.disc, names, { parentPrec: 0, equal: 'left' });
        lines.push(`${indent}switch (${disc}) {`);
        for (const entry of stmt.cases) {
          for (const test of entry.tests) {
            lines.push(
              `${indent}  case ${expression(test, names, { parentPrec: 0, equal: 'left' })}:`,
            );
          }
          const body = printStatements(entry.body, names, depth + 2);
          if (body.length > 0) lines.push(body);
        }
        if (stmt.defaultBody !== undefined) {
          lines.push(`${indent}  default:`);
          const body = printStatements(stmt.defaultBody, names, depth + 2);
          if (body.length > 0) lines.push(body);
        }
        lines.push(`${indent}}`);
        break;
      }
      case 'try': {
        lines.push(`${indent}try ${printBlock(stmt.block, names, depth)}`);
        if (stmt.catchBlock !== undefined) {
          const param = stmt.catchParam === undefined ? '' : ` (${names.nameOf(stmt.catchParam)})`;
          lines.push(`${indent}catch${param} ${printBlock(stmt.catchBlock, names, depth)}`);
        }
        if (stmt.finalizer !== undefined) {
          lines.push(`${indent}finally ${printBlock(stmt.finalizer, names, depth)}`);
        }
        break;
      }
      case 'return':
        lines.push(
          stmt.arg === undefined
            ? `${indent}return;`
            : `${indent}return ${expression(stmt.arg, names, { parentPrec: 0, equal: 'left' })};`,
        );
        break;
      case 'throw':
        lines.push(`${indent}throw ${expression(stmt.arg, names, { parentPrec: 0, equal: 'left' })};`);
        break;
      case 'break':
        lines.push(`${indent}break;`);
        break;
      case 'continue':
        lines.push(`${indent}continue;`);
        break;
      case 'debugger':
        lines.push(`${indent}debugger;`);
        break;
      case 'empty':
        lines.push(`${indent};`);
        break;
    }
  }
  return lines.join('\n');
}

export function printExpression(expr: JsExpr, names: NameResolver): string {
  return expression(expr, names);
}

export function printProgram(stmts: readonly JsStmt[], names: NameResolver): string {
  return `${printStatements(stmts, names)}\n`;
}
