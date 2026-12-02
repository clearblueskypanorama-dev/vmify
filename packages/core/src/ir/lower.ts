import { analyzeScopes, type BindingInfo, type ReferenceInfo, type ScopeGraph } from './scope.js';
import type { BasicBlock, ConstantValue, FunctionIR, IrOp, IrTerminator, ModuleIR } from './types.js';

/**
 * AST down to `FunctionIR` for the v0 subset: expressions, variables, `return`,
 * blocks and short-circuit operators. Control-flow statements, calls, objects,
 * closures and `try` land in later slices and are rejected explicitly.
 *
 * Only module source is accepted: module top-level bindings are module-scoped,
 * so mapping them to frame slots is correct. Script top-level `var` needs the
 * global-object semantics that `globalLexical` does not model yet.
 */

type AstNode = { type: string } & Record<string, unknown>;

export class UnsupportedSyntaxError extends Error {
  constructor(
    readonly nodeType: string,
    readonly start: number,
    readonly reason: string,
  ) {
    super(`unsupported syntax "${nodeType}" at ${String(start)}: ${reason}`);
    this.name = 'UnsupportedSyntaxError';
  }
}

export interface LowerOptions {
  sourceType?: 'module' | 'script';
}

export interface LoweredProgram {
  module: ModuleIR;
  scopes: ScopeGraph;
}

function asNode(value: unknown): AstNode | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as { type?: unknown };
  return typeof candidate.type === 'string' ? (value as AstNode) : undefined;
}

function asNodes(value: unknown): AstNode[] {
  if (!Array.isArray(value)) return [];
  const nodes: AstNode[] = [];
  for (const entry of value) {
    const node = asNode(entry);
    if (node !== undefined) nodes.push(node);
  }
  return nodes;
}

function startOf(node: AstNode): number {
  return typeof node.start === 'number' ? node.start : 0;
}

const BINARY_OP: Record<string, IrOp['op']> = {
  '+': 'ADD_ANY',
  '-': 'SUB_ANY',
  '*': 'MUL_ANY',
  '/': 'DIV_ANY',
  '%': 'MOD_ANY',
  '**': 'POW_ANY',
  '==': 'EQ',
  '!=': 'NEQ',
  '===': 'SEQ',
  '!==': 'SNEQ',
  '<': 'LT',
  '<=': 'LTE',
  '>': 'GT',
  '>=': 'GTE',
  '&': 'BIT_AND',
  '|': 'BIT_OR',
  '^': 'BIT_XOR',
  '<<': 'SHL',
  '>>': 'SHR',
  '>>>': 'USHR',
};

const UNARY_OP: Record<string, IrOp['op']> = {
  '-': 'NEG',
  '+': 'POS',
  '!': 'NOT',
  '~': 'BIT_NOT',
  typeof: 'TYPEOF',
};

class Lowerer {
  readonly constants: ConstantValue[] = [];
  readonly blocks: BasicBlock[] = [];
  private current!: BasicBlock;
  private nextRegister = 0;
  private readonly slots = new Map<number, number>();
  private readonly references = new Map<number, ReferenceInfo>();
  private readonly bindings = new Map<number, BindingInfo>();
  private undefinedRegister: number | null = null;
  private readonly functionScopeId = 0;

  constructor(private readonly scopes: ScopeGraph) {
    for (const reference of scopes.references) this.references.set(reference.start, reference);
    for (const binding of scopes.bindings) this.bindings.set(binding.id, binding);
  }

  build(program: AstNode): ModuleIR {
    this.current = this.createBlock();
    this.initializeScope(this.functionScopeId);
    this.lowerStatements(asNodes(program.body), this.functionScopeId);
    const tail = this.undefinedSlot();
    this.terminate({ op: 'RET', valSlot: tail });

    const entry: FunctionIR = {
      id: 0,
      name: '<module>',
      strict: true,
      isAsync: false,
      isArrow: false,
      usesArguments: false,
      isMappedArguments: false,
      paramCount: 0,
      totalParams: 0,
      localCount: this.nextRegister,
      capturedCells: [],
      blocks: this.blocks,
      exceptions: [],
    };
    return { sourceType: 'module', strict: true, constants: this.constants, functions: [entry] };
  }

  // ---- infrastructure -----------------------------------------------------

  private createBlock(): BasicBlock {
    const block: BasicBlock = {
      id: this.blocks.length,
      loopDepth: 0,
      isHotLoop: false,
      ops: [],
      terminator: { op: 'RET', valSlot: 0 },
    };
    this.blocks.push(block);
    return block;
  }

  private emit(op: IrOp): void {
    this.current.ops.push(op);
  }

  private terminate(terminator: IrTerminator): void {
    this.current.terminator = terminator;
  }

  private alloc(): number {
    return this.nextRegister++;
  }

  private undefinedSlot(): number {
    if (this.undefinedRegister === null) {
      this.undefinedRegister = this.alloc();
      this.emit({
        op: 'CONST',
        dst: this.undefinedRegister,
        constIdx: this.addConstant({ kind: 'undefined' }),
      });
    }
    return this.undefinedRegister;
  }

  private slotFor(binding: BindingInfo): number {
    let slot = this.slots.get(binding.id);
    if (slot === undefined) {
      slot = this.alloc();
      this.slots.set(binding.id, slot);
    }
    return slot;
  }

  private bindingByName(scopeId: number, name: string): BindingInfo | undefined {
    return this.scopes.bindings.find(
      (binding) => binding.scopeId === scopeId && binding.name === name,
    );
  }

  private initializeScope(scopeId: number): void {
    for (const binding of this.scopes.bindings) {
      if (binding.scopeId !== scopeId) continue;
      // Function and import bindings have no frame representation in v0; the
      // statement lowering rejects the syntax that introduces them.
      if (binding.kind === 'function' || binding.kind === 'import') continue;
      const slot = this.slotFor(binding);
      if (binding.kind === 'var') {
        this.emit({ op: 'MOV', dst: slot, src: this.undefinedSlot() });
      } else if (binding.tdz) {
        this.emit({ op: 'LOAD_UNINIT', dst: slot });
      }
    }
  }

  // ---- constants ----------------------------------------------------------

  private addConstant(value: ConstantValue): number {
    const existing = this.constants.findIndex((entry) => sameConstant(entry, value));
    if (existing >= 0) return existing;
    this.constants.push(value);
    return this.constants.length - 1;
  }

  private constantSlot(value: ConstantValue): number {
    const slot = this.alloc();
    this.emit({ op: 'CONST', dst: slot, constIdx: this.addConstant(value) });
    return slot;
  }

  private stringConstant(value: string): number {
    return this.addConstant({ kind: 'string', value });
  }

  // ---- statements ---------------------------------------------------------

  private lowerStatements(statements: readonly AstNode[], scopeId: number): void {
    for (const statement of statements) this.lowerStatement(statement, scopeId);
  }

  private lowerStatement(node: AstNode, scopeId: number): void {
    switch (node.type) {
      case 'EmptyStatement':
        return;
      case 'BlockStatement': {
        const blockScope = this.scopeOfBlock(node);
        this.initializeScope(blockScope);
        this.lowerStatements(asNodes(node.body), blockScope);
        return;
      }
      case 'ExpressionStatement': {
        const expression = asNode(node.expression);
        if (expression !== undefined) this.lowerExpression(expression, scopeId);
        return;
      }
      case 'VariableDeclaration': {
        this.lowerVariableDeclaration(node, scopeId);
        return;
      }
      case 'ReturnStatement': {
        const argument = asNode(node.argument);
        const value = argument === undefined ? this.undefinedSlot() : this.lowerExpression(argument, scopeId);
        this.terminate({ op: 'RET', valSlot: value });
        this.current = this.createBlock();
        return;
      }
      default:
        throw new UnsupportedSyntaxError(node.type, startOf(node), 'not lowered in v0');
    }
  }

  private scopeOfBlock(node: AstNode): number {
    const start = startOf(node);
    const scope = this.scopes.scopes.find((entry) => entry.kind === 'block' && entry.start === start);
    if (scope === undefined) throw new Error(`no block scope recorded at ${String(start)}`);
    return scope.id;
  }

  private lowerVariableDeclaration(node: AstNode, scopeId: number): void {
    const kind = node.kind;
    if (kind !== 'var' && kind !== 'let' && kind !== 'const') {
      throw new UnsupportedSyntaxError(node.type, startOf(node), `declaration kind ${String(kind)}`);
    }
    const targetScope = kind === 'var' ? this.functionScopeId : scopeId;
    for (const declarator of asNodes(node.declarations)) {
      const id = asNode(declarator.id);
      if (id === undefined || id.type !== 'Identifier') {
        throw new UnsupportedSyntaxError(node.type, startOf(node), 'only simple identifier declarators');
      }
      const binding = this.bindingByName(targetScope, String(id.name));
      if (binding === undefined) {
        throw new UnsupportedSyntaxError(node.type, startOf(node), `no binding for ${String(id.name)}`);
      }
      const slot = this.slotFor(binding);
      const init = asNode(declarator.init);
      if (init !== undefined) {
        const value = this.lowerExpression(init, scopeId);
        this.emit({ op: 'MOV', dst: slot, src: value });
      } else if (kind !== 'var') {
        this.emit({ op: 'MOV', dst: slot, src: this.undefinedSlot() });
      }
    }
  }

  // ---- expressions --------------------------------------------------------

  private lowerExpression(node: AstNode, scopeId: number): number {
    switch (node.type) {
      case 'Literal':
        return this.lowerLiteral(node);
      case 'Identifier':
        return this.lowerIdentifier(node);
      case 'UnaryExpression':
        return this.lowerUnary(node, scopeId);
      case 'BinaryExpression':
        return this.lowerBinary(node, scopeId);
      case 'LogicalExpression':
        return this.lowerLogical(node, scopeId);
      case 'ConditionalExpression':
        return this.lowerConditional(node, scopeId);
      case 'AssignmentExpression':
        return this.lowerAssignment(node, scopeId);
      case 'UpdateExpression':
        return this.lowerUpdate(node, scopeId);
      default:
        throw new UnsupportedSyntaxError(node.type, startOf(node), 'not lowered in v0');
    }
  }

  private lowerLiteral(node: AstNode): number {
    if (typeof node.bigint === 'string') {
      return this.constantSlot({ kind: 'bigint', value: node.bigint });
    }
    const regex = asNode(node.regex);
    if (regex !== undefined) {
      return this.constantSlot({
        kind: 'regexp',
        pattern: String(regex.pattern),
        flags: String(regex.flags),
      });
    }
    const value = node.value;
    if (value === null) return this.constantSlot({ kind: 'null' });
    if (typeof value === 'boolean') return this.constantSlot({ kind: 'boolean', value });
    if (typeof value === 'number') return this.constantSlot({ kind: 'number', value });
    if (typeof value === 'string') return this.constantSlot({ kind: 'string', value });
    throw new UnsupportedSyntaxError(node.type, startOf(node), 'unsupported literal');
  }

  private lowerIdentifier(node: AstNode): number {
    const name = String(node.name);
    const reference = this.references.get(startOf(node));
    if (reference === undefined) {
      throw new UnsupportedSyntaxError('Identifier', startOf(node), `no reference recorded for ${name}`);
    }
    if (reference.bindingId === null) {
      if (name === 'undefined') return this.undefinedSlot();
      const dst = this.alloc();
      this.emit({ op: 'LOAD_GLOBAL', dst, nameConstIdx: this.stringConstant(name) });
      return dst;
    }
    const binding = this.bindings.get(reference.bindingId);
    if (binding === undefined) throw new Error(`unknown binding ${String(reference.bindingId)}`);
    const source = this.slotFor(binding);
    if (binding.tdz) this.emit({ op: 'CHECK_TDZ', src: source });
    // Copy into a fresh register: a later write to the binding must not
    // retroactively change a value that was already read.
    const dst = this.alloc();
    this.emit({ op: 'MOV', dst, src: source });
    return dst;
  }

  private lowerUnary(node: AstNode, scopeId: number): number {
    const operator = String(node.operator);
    const argument = asNode(node.argument);
    if (argument === undefined) throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing operand');
    if (operator === 'void') {
      this.lowerExpression(argument, scopeId);
      return this.constantSlot({ kind: 'undefined' });
    }
    if (operator === 'typeof' && argument.type === 'Identifier') {
      const reference = this.references.get(startOf(argument));
      if (reference !== undefined && reference.bindingId === null) {
        const dst = this.alloc();
        this.emit({
          op: 'TYPEOF_GLOBAL',
          dst,
          nameConstIdx: this.stringConstant(String(argument.name)),
        });
        return dst;
      }
    }
    const opcode = UNARY_OP[operator];
    if (opcode === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), `unary operator ${operator}`);
    }
    const operand = this.lowerExpression(argument, scopeId);
    const dst = this.alloc();
    this.emit({ op: opcode, dst, src: operand } as IrOp);
    return dst;
  }

  private lowerBinary(node: AstNode, scopeId: number): number {
    const operator = String(node.operator);
    const opcode = BINARY_OP[operator];
    if (opcode === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), `binary operator ${operator}`);
    }
    const left = this.lowerExpression(asNode(node.left)!, scopeId);
    const right = this.lowerExpression(asNode(node.right)!, scopeId);
    const dst = this.alloc();
    this.emit({ op: opcode, dst, a: left, b: right } as IrOp);
    return dst;
  }

  private lowerLogical(node: AstNode, scopeId: number): number {
    const operator = String(node.operator);
    if (operator !== '&&' && operator !== '||' && operator !== '??') {
      throw new UnsupportedSyntaxError(node.type, startOf(node), `logical operator ${operator}`);
    }
    const left = this.lowerExpression(asNode(node.left)!, scopeId);
    const result = this.alloc();
    const takeLeft = this.createBlock();
    const takeRight = this.createBlock();
    const join = this.createBlock();

    // `JMP_IF_FALSE.thenBlock` is the true path; `elseBlock` is the false path.
    if (operator === '&&') {
      this.terminate({ op: 'JMP_IF_FALSE', condSlot: left, thenBlock: takeRight.id, elseBlock: takeLeft.id });
    } else if (operator === '||') {
      this.terminate({ op: 'JMP_IF_FALSE', condSlot: left, thenBlock: takeLeft.id, elseBlock: takeRight.id });
    } else {
      const nullish = this.alloc();
      this.emit({ op: 'EQ', dst: nullish, a: left, b: this.constantSlot({ kind: 'null' }) });
      this.terminate({ op: 'JMP_IF_FALSE', condSlot: nullish, thenBlock: takeRight.id, elseBlock: takeLeft.id });
    }

    this.current = takeLeft;
    this.emit({ op: 'MOV', dst: result, src: left });
    this.terminate({ op: 'JMP', targetBlock: join.id });

    this.current = takeRight;
    const right = this.lowerExpression(asNode(node.right)!, scopeId);
    this.emit({ op: 'MOV', dst: result, src: right });
    this.terminate({ op: 'JMP', targetBlock: join.id });

    this.current = join;
    return result;
  }

  private lowerConditional(node: AstNode, scopeId: number): number {
    const test = this.lowerExpression(asNode(node.test)!, scopeId);
    const result = this.alloc();
    const consequentBlock = this.createBlock();
    const alternateBlock = this.createBlock();
    const joinBlock = this.createBlock();

    this.terminate({ op: 'JMP_IF_FALSE', condSlot: test, thenBlock: consequentBlock.id, elseBlock: alternateBlock.id });
    this.current = consequentBlock;
    const consequent = this.lowerExpression(asNode(node.consequent)!, scopeId);
    this.emit({ op: 'MOV', dst: result, src: consequent });
    this.terminate({ op: 'JMP', targetBlock: joinBlock.id });
    this.current = alternateBlock;
    const alternate = this.lowerExpression(asNode(node.alternate)!, scopeId);
    this.emit({ op: 'MOV', dst: result, src: alternate });
    this.terminate({ op: 'JMP', targetBlock: joinBlock.id });
    this.current = joinBlock;
    return result;
  }

  private lowerUpdate(node: AstNode, scopeId: number): number {
    const argument = asNode(node.argument);
    if (argument === undefined || argument.type !== 'Identifier') {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'update target must be an identifier');
    }
    const target = this.assignableSlot(argument);
    const increment = node.operator === '++';
    const dst = this.alloc();
    this.emit(
      node.prefix === true
        ? { op: increment ? 'INC' : 'DEC', target }
        : { op: increment ? 'POST_INC' : 'POST_DEC', dst, target },
    );
    if (node.prefix === true) {
      this.emit({ op: 'MOV', dst, src: target });
    }
    return dst;
  }

  private lowerAssignment(node: AstNode, scopeId: number): number {
    const operator = String(node.operator);
    const left = asNode(node.left);
    if (left === undefined || left.type !== 'Identifier') {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'assignment target must be an identifier');
    }
    const reference = this.references.get(startOf(left));
    if (reference === undefined) {
      throw new UnsupportedSyntaxError('Identifier', startOf(left), 'no reference recorded');
    }
    const binding =
      reference.bindingId === null ? undefined : this.bindings.get(reference.bindingId);
    if (binding !== undefined && binding.kind === 'const') {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'const reassignment needs a runtime TypeError');
    }

    if (operator === '=') {
      const value = this.lowerExpression(asNode(node.right)!, scopeId);
      this.storeReference(left, reference, binding, value);
      return value;
    }

    const base = operator.slice(0, -1);
    const opcode = BINARY_OP[base];
    if (opcode === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), `assignment operator ${operator}`);
    }
    const current = this.lowerIdentifier(left);
    const right = this.lowerExpression(asNode(node.right)!, scopeId);
    const value = this.alloc();
    this.emit({ op: opcode, dst: value, a: current, b: right } as IrOp);
    this.storeReference(left, reference, binding, value);
    return value;
  }

  private assignableSlot(node: AstNode): number {
    const reference = this.references.get(startOf(node));
    if (reference === undefined) {
      throw new UnsupportedSyntaxError('Identifier', startOf(node), 'no reference recorded');
    }
    if (reference.bindingId === null) {
      throw new UnsupportedSyntaxError('Identifier', startOf(node), 'update of an unresolved identifier');
    }
    const binding = this.bindings.get(reference.bindingId);
    if (binding === undefined) throw new Error(`unknown binding ${String(reference.bindingId)}`);
    if (binding.kind === 'const') {
      throw new UnsupportedSyntaxError('Identifier', startOf(node), 'const reassignment needs a runtime TypeError');
    }
    return this.slotFor(binding);
  }

  private storeReference(
    node: AstNode,
    reference: ReferenceInfo,
    binding: BindingInfo | undefined,
    value: number,
  ): void {
    if (binding === undefined) {
      this.emit({
        op: 'STORE_GLOBAL',
        nameConstIdx: this.stringConstant(String(node.name)),
        src: value,
      });
      return;
    }
    this.emit({ op: 'MOV', dst: this.slotFor(binding), src: value });
  }
}

function sameConstant(left: ConstantValue, right: ConstantValue): boolean {
  if (left.kind !== right.kind) return false;
  switch (left.kind) {
    case 'null':
    case 'undefined':
      return true;
    case 'number':
      return Object.is(left.value, (right as { value: number }).value);
    case 'bigint':
    case 'string':
    case 'boolean':
      return left.value === (right as { value: typeof left.value }).value;
    case 'regexp': {
      const other = right as { pattern: string; flags: string };
      return left.pattern === other.pattern && left.flags === other.flags;
    }
  }
}

export function lowerProgram(program: unknown, options: LowerOptions = {}): LoweredProgram {
  const root = asNode(program);
  if (root === undefined || root.type !== 'Program') {
    throw new TypeError('lowerProgram expects a Program node');
  }
  const sourceType = options.sourceType ?? 'module';
  if (sourceType !== 'module') {
    throw new UnsupportedSyntaxError('Program', 0, 'only module mode is supported in v0');
  }
  const scopes = analyzeScopes(root, { sourceType });
  const module = new Lowerer(scopes).build(root);
  return { module, scopes };
}
