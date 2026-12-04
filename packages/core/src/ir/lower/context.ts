import { asNode, startOf, type AstNode } from '../ast.js';
import { computeLoopDepths } from '../loops.js';
import type { BindingInfo, ReferenceInfo, ScopeGraph } from '../scope.js';
import type { BasicBlock, ConstantValue, ExceptionEntry, FunctionIR, IrOp, IrTerminator, ModuleIR } from '../types.js';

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
  /**
   * `V2-2` selective lowering. When present, only these top-level function
   * nodes and their nested functions are lowered; bindings declared outside
   * that forest become globals for the host `env` bridge.
   */
  targetStarts?: readonly number[];
}

export interface LoweredProgram {
  module: ModuleIR;
  scopes: ScopeGraph;
}

export const BINARY_OP: Record<string, IrOp['op']> = {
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

export const UNARY_OP: Record<string, IrOp['op']> = {
  '-': 'NEG',
  '+': 'POS',
  '!': 'NOT',
  '~': 'BIT_NOT',
  typeof: 'TYPEOF',
};

export interface JumpTarget {
  /** Labels attached to the target statement, outermost first. */
  labels: readonly string[];
  /** Only `loop` targets accept `continue`; unlabeled `break` skips `label`. */
  kind: 'loop' | 'switch' | 'label';
  breakBlock: number;
  /** Continue destination for iteration statements. */
  continueBlock: number | null;
  /** Abrupt actions to run on `break`; includes the loop's iterator close. */
  actionDepth: number;
  /** Abrupt actions to run on `continue`; excludes the target loop's close. */
  continueDepth: number;
}

export type JumpTargetOptions = Pick<JumpTarget, 'labels' | 'kind' | 'breakBlock' | 'continueBlock'> &
  Partial<Pick<JumpTarget, 'actionDepth' | 'continueDepth'>>;

/**
 * Work that must run when control leaves a region abruptly. `finally` bodies and
 * iterator closes share one stack so their nesting order is preserved.
 */
export type AbruptAction =
  | { kind: 'finally'; body: AstNode }
  | { kind: 'close'; iterator: number; isAsync: boolean; closeState: number };

export function sameConstant(left: ConstantValue, right: ConstantValue): boolean {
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

export class ModuleBuilder {
  readonly constants: ConstantValue[] = [];
  readonly functions: FunctionIR[] = [];
  readonly functionIdByBinding = new Map<number, number>();
  readonly functionIdByStart = new Map<number, number>();
  readonly reassignedBindings = new Set<number>();
  /** functionId → binding ids captured from an outer function, sorted. */
  readonly capturedByFunction = new Map<number, number[]>();
  /** functionId → binding ids declared here that need a cell. */
  readonly cellBindings = new Map<number, Set<number>>();
  /** functionId → the function's own name binding, lowered as a local cell. */
  readonly selfBindings = new Map<number, number>();

  addConstant(value: ConstantValue): number {
    const existing = this.constants.findIndex((entry) => sameConstant(entry, value));
    if (existing >= 0) return existing;
    this.constants.push(value);
    return this.constants.length - 1;
  }

  /** Function that owns a target's own-name cell, if `bindingId` is one. */
  selfOwnerOf(bindingId: number): number | undefined {
    for (const [fnId, id] of this.selfBindings) {
      if (id === bindingId) return fnId;
    }
    return undefined;
  }
}

/**
 * Acyclic dispatch bridge between feature lowering modules.
 * Injected once by `lower/index.ts`, keeping every feature module dependent only on `context.ts`.
 */
export interface LowerDispatch {
  lowerStatement(ctx: LowerContext, node: AstNode): void;
  lowerStatements(ctx: LowerContext, statements: readonly AstNode[]): void;
  lowerExpression(ctx: LowerContext, node: AstNode): number;
  lowerPattern(ctx: LowerContext, pattern: AstNode, value: number, scopeId: number, fresh?: boolean): void;
  lowerAssignmentPattern(ctx: LowerContext, pattern: AstNode, value: number): void;
  lowerVariableDeclaration(ctx: LowerContext, node: AstNode): void;
  lowerForOf(ctx: LowerContext, node: AstNode, labels?: readonly string[]): void;
  lowerIteratorClose(
    ctx: LowerContext,
    iterator: number,
    isAsync: boolean,
    closeState: number,
    ignoreErrors: boolean,
  ): void;
  appendIterable(ctx: LowerContext, target: number, source: number): void;
  lowerClass(ctx: LowerContext, node: AstNode, isDeclaration: boolean): number;
  lowerCall(ctx: LowerContext, node: AstNode): number;
  lowerNew(ctx: LowerContext, node: AstNode): number;
}

export class LowerContext {
  readonly blocks: BasicBlock[] = [];
  current!: BasicBlock;
  reachable = true;
  readonly slots = new Map<number, number>();
  readonly cellSlots = new Map<number, number>();
  readonly capturedSlots: number[] = [];
  readonly exceptions: ExceptionEntry[] = [];
  readonly abruptStack: AbruptAction[] = [];
  readonly jumpTargets: JumpTarget[] = [];
  readonly paramTdz = new Set<number>();
  currentScopeId: number;
  isAsync = false;
  isArrow = false;

  private nextRegister = 0;
  private undefinedRegister: number | null = null;
  private undefinedBlock: number | null = null;
  /** Parameters destructured by the prologue; they start in TDZ until written. */
  private stagedParams = false;

  constructor(
    readonly module: ModuleBuilder,
    readonly scopes: ScopeGraph,
    readonly references: Map<number, ReferenceInfo>,
    readonly bindings: Map<number, BindingInfo>,
    readonly scopeId: number,
    readonly functionId: number,
    readonly capturedBindings: readonly number[],
    readonly dispatch: LowerDispatch,
    readonly outerBindings: ReadonlySet<number> = new Set<number>(),
    readonly selfBindingId: number | undefined = undefined,
  ) {
    this.currentScopeId = scopeId;
  }

  /** True when a binding lives outside the selectively lowered forest. */
  isOuterBinding(binding: BindingInfo): boolean {
    if (this.outerBindings.has(binding.id)) return true;
    // A target's self cell is local to that target (and its descendants). A
    // sibling reads the name through the env bridge, not an uninitialized cell.
    const owner = this.module.selfOwnerOf(binding.id);
    if (owner === undefined || owner === this.functionId) return false;
    return !this.capturedBindings.includes(binding.id);
  }

  build(
    name: string,
    strict: boolean,
    totalParams: number,
    paramCount: number,
    body: readonly AstNode[],
    isAsync = false,
    isArrow = false,
    bodyExpression: AstNode | undefined = undefined,
    params: readonly AstNode[] = [],
    usesArguments = false,
    isMappedArguments = false,
  ): FunctionIR {
    this.isAsync = isAsync;
    this.isArrow = isArrow;
    this.current = this.createBlock();
    this.stagedParams = params.some((param) => param.type !== 'Identifier');
    if (this.stagedParams) {
      // Simple layouts let the frame copy arguments straight into the parameter
      // slots. A pattern or default needs the raw argument first, so keep slots
      // 0..totalParams-1 as staging and destructure them in the prologue.
      for (let index = 0; index < totalParams; index++) this.alloc();
      for (const binding of this.scopes.bindings) {
        if (binding.scopeId === this.scopeId && binding.kind === 'param') {
          this.paramTdz.add(binding.id);
        }
      }
    } else {
      // Parameters occupy the first slots, in declaration order.
      for (const binding of this.scopes.bindings) {
        if (binding.scopeId === this.scopeId && binding.kind === 'param') this.slotFor(binding);
      }
    }
    // Captured cells arrive through dedicated slots, in the callee's declared order.
    for (const bindingId of this.capturedBindings) {
      const slot = this.alloc();
      this.cellSlots.set(bindingId, slot);
      this.capturedSlots.push(slot);
    }
    this.initializeScope(this.scopeId);
    this.initializeSelfBinding();
    if (usesArguments) {
      // The `arguments` binding is an implicit parameter, written before defaults
      // so `function f(a = arguments.length) {}` sees the real argument list.
      const argumentsBinding = this.scopes.bindings.find(
        (binding) => binding.scopeId === this.scopeId && binding.kind === 'arguments',
      );
      if (argumentsBinding !== undefined) {
        const value = this.alloc();
        this.emit({ op: 'GET_ARGS', dst: value });
        this.writeBinding(argumentsBinding, value);
      }
    }
    if (this.stagedParams) {
      // Parameters initialize left to right, so a default may read earlier ones
      // and a later one is still in TDZ.
      for (let index = 0; index < params.length; index++) {
        const param = params[index]!;
        if (param.type === 'RestElement') {
          const argument = asNode(param.argument);
          if (argument === undefined) {
            throw new UnsupportedSyntaxError(param.type, startOf(param), 'missing rest target');
          }
          const rest = this.alloc();
          this.emit({ op: 'REST_ARGS', dst: rest, start: index });
          this.dispatch.lowerPattern(this, argument, rest, this.scopeId);
          continue;
        }
        this.dispatch.lowerPattern(this, param, index, this.scopeId);
      }
    }
    if (bodyExpression !== undefined) {
      const value = this.dispatch.lowerExpression(this, bodyExpression);
      this.terminate({ op: 'RET', valSlot: value });
    } else {
      this.dispatch.lowerStatements(this, body);
      if (this.reachable) {
        this.terminate({ op: 'RET', valSlot: this.undefinedSlot() });
      }
    }
    const loopDepths = computeLoopDepths(this.blocks);
    for (const block of this.blocks) {
      const depth = loopDepths.get(block.id) ?? 0;
      block.loopDepth = depth;
      block.isHotLoop = depth >= 1;
    }
    return {
      id: this.functionId,
      name,
      strict,
      isAsync: this.isAsync,
      isArrow: this.isArrow,
      usesArguments,
      isMappedArguments,
      paramCount,
      totalParams,
      localCount: this.nextRegister,
      capturedCells: this.capturedSlots,
      blocks: this.blocks,
      exceptions: this.exceptions,
    };
  }

  createBlock(): BasicBlock {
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

  pushJumpTarget(target: JumpTargetOptions): void {
    const depth = this.abruptStack.length;
    this.jumpTargets.push({
      ...target,
      actionDepth: target.actionDepth ?? depth,
      continueDepth: target.continueDepth ?? depth,
    });
  }

  popJumpTarget(): void {
    this.jumpTargets.pop();
  }

  /** Resolves a labeled or unlabeled jump, innermost target first. */
  findJumpTarget(label: string | null, isContinue: boolean): JumpTarget | undefined {
    for (let index = this.jumpTargets.length - 1; index >= 0; index--) {
      const target = this.jumpTargets[index]!;
      if (label === null) {
        // An unlabeled break reaches loops and switches, never a bare label block.
        if (isContinue ? target.kind === 'loop' : target.kind !== 'label') return target;
        continue;
      }
      if (!target.labels.includes(label)) continue;
      return !isContinue || target.kind === 'loop' ? target : undefined;
    }
    return undefined;
  }

  emit(op: IrOp): void {
    this.current.ops.push(op);
  }

  terminate(terminator: IrTerminator): void {
    this.current.terminator = terminator;
  }

  alloc(): number {
    return this.nextRegister++;
  }

  constantSlot(value: ConstantValue): number {
    const slot = this.alloc();
    this.emit({ op: 'CONST', dst: slot, constIdx: this.module.addConstant(value) });
    return slot;
  }

  undefinedSlot(): number {
    const constIdx = this.module.addConstant({ kind: 'undefined' });
    if (this.undefinedRegister === null) {
      this.undefinedRegister = this.alloc();
      this.emit({ op: 'CONST', dst: this.undefinedRegister, constIdx });
      this.undefinedBlock = this.current.id;
      return this.undefinedRegister;
    }
    // The register is shared, so a block that reads it on a fresh path needs its
    // own definition; otherwise the read is not dominated by the first CONST.
    if (this.undefinedBlock !== this.current.id) {
      this.emit({ op: 'CONST', dst: this.undefinedRegister, constIdx });
      this.undefinedBlock = this.current.id;
    }
    return this.undefinedRegister;
  }

  contiguous(values: readonly number[]): number {
    // Reserve the whole window: later `alloc()` calls must not reuse these slots.
    const start = this.alloc();
    for (let index = 1; index < values.length; index++) this.alloc();
    values.forEach((value, index) => {
      this.emit({ op: 'MOV', dst: start + index, src: value });
    });
    return start;
  }

  propertyKey(node: AstNode | undefined): number {
    if (node === undefined) throw new UnsupportedSyntaxError('Property', 0, 'missing key');
    if (node.type === 'Identifier') {
      return this.constantSlot({ kind: 'string', value: String(node.name) });
    }
    if (node.type === 'Literal') {
      if (typeof node.value === 'string') return this.constantSlot({ kind: 'string', value: node.value });
      if (typeof node.value === 'number') return this.constantSlot({ kind: 'number', value: node.value });
      if (typeof node.bigint === 'string') return this.constantSlot({ kind: 'bigint', value: node.bigint });
    }
    throw new UnsupportedSyntaxError(node.type, startOf(node), 'unsupported property key');
  }

  memberKey(member: AstNode): number {
    if (member.computed === true) return this.dispatch.lowerExpression(this, asNode(member.property)!);
    return this.propertyKey(asNode(member.property));
  }

  slotFor(binding: BindingInfo): number {
    let slot = this.slots.get(binding.id);
    if (slot === undefined) {
      slot = this.alloc();
      this.slots.set(binding.id, slot);
    }
    return slot;
  }

  bindingByName(scopeId: number, name: string): BindingInfo | undefined {
    return this.scopes.bindings.find(
      (binding) => binding.scopeId === scopeId && binding.name === name,
    );
  }

  initializeScope(scopeId: number): void {
    const scopeBindings = this.scopes.bindings.filter(
      (binding) => binding.scopeId === scopeId && binding.kind !== 'import',
    );
    const cellBindings = this.module.cellBindings.get(this.functionId);

    // Pass 1: every captured binding declared here gets its cell up front, so a
    // closure that captures a sibling (mutual recursion) sees an existing cell.
    for (const binding of scopeBindings) {
      if (cellBindings?.has(binding.id) !== true) continue;
      if (this.cellSlots.has(binding.id)) continue;
      const cellSlot = this.alloc();
      this.cellSlots.set(binding.id, cellSlot);
      if (binding.tdz || this.paramTdz.has(binding.id)) {
        const hole = this.alloc();
        this.emit({ op: 'LOAD_UNINIT', dst: hole });
        this.emit({ op: 'CELL_NEW', dst: cellSlot, initSrc: hole });
      } else {
        this.emit({ op: 'CELL_NEW', dst: cellSlot, initSrc: this.undefinedSlot() });
      }
    }

    // Pass 2: initial values.
    for (const binding of scopeBindings) {
      const cellSlot = this.cellSlots.get(binding.id);
      if (binding.kind === 'function') {
        const fnId = this.module.functionIdByBinding.get(binding.id);
        if (fnId === undefined) continue;
        const temp = this.alloc();
        this.functionValue(fnId, temp);
        if (cellSlot !== undefined) {
          this.emit({ op: 'CELL_SET', cellSlot, src: temp });
        } else {
          this.emit({ op: 'MOV', dst: this.slotFor(binding), src: temp });
        }
        continue;
      }
      if (this.paramTdz.has(binding.id)) {
        // The prologue destructures the staged argument into this binding; a cell
        // was already created with a TDZ value in pass 1.
        if (cellSlot === undefined) this.emit({ op: 'LOAD_UNINIT', dst: this.slotFor(binding) });
        continue;
      }
      if (cellSlot !== undefined) {
        if (binding.kind === 'param') {
          this.emit({ op: 'CELL_SET', cellSlot, src: this.slotFor(binding) });
        }
        continue;
      }
      const slot = this.slotFor(binding);
      if (binding.kind === 'var') {
        this.emit({ op: 'MOV', dst: slot, src: this.undefinedSlot() });
      } else if (binding.tdz) {
        this.emit({ op: 'LOAD_UNINIT', dst: slot });
      }
    }
  }

  /** Name binding of a named function expression, declared in its own scope. */
  namedFunctionBinding(node: AstNode): BindingInfo | undefined {
    if (node.type !== 'FunctionExpression') return undefined;
    const id = asNode(node.id);
    if (id === undefined) return undefined;
    const start = startOf(node);
    const scope = this.scopes.scopes.find(
      (entry) => entry.kind === 'function-name' && entry.start === start,
    );
    if (scope === undefined) return undefined;
    return this.bindingByName(scope.id, String(id.name));
  }

  /** The name of a named function expression is immutable, like `const`. */
  isImmutableNameBinding(binding: BindingInfo): boolean {
    return this.scopes.scopes[binding.scopeId]?.kind === 'function-name';
  }

  rejectImmutableWrite(node: AstNode, binding: BindingInfo | undefined): void {
    if (binding === undefined) return;
    // Outer bindings become strict `env` stores, so an immutable outer binding
    // must fail at runtime exactly like the host would.
    if (this.isOuterBinding(binding)) return;
    if (binding.kind === 'const') {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'const reassignment needs a runtime TypeError');
    }
    if (this.isImmutableNameBinding(binding)) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'assignment to a named function expression');
    }
  }

  /**
   * A selectively lowered target owns its own name: recursion must resolve
   * inside the frame, not through the host `env`. One cell per frame keeps the
   * value stable for `f === f` while `CALL_DIRECT` still skips the cell.
   */
  private initializeSelfBinding(): void {
    const bindingId = this.selfBindingId;
    if (bindingId === undefined) return;
    const cell = this.alloc();
    this.cellSlots.set(bindingId, cell);
    const undefinedValue = this.undefinedSlot();
    this.emit({ op: 'CELL_NEW', dst: cell, initSrc: undefinedValue });
    const closure = this.alloc();
    this.functionValue(this.functionId, closure);
    this.emit({ op: 'CELL_SET', cellSlot: cell, src: closure });
  }

  /** Builds a callable value for `fnId`, supplying captured cells from this frame. */
  functionValue(fnId: number, dst: number): void {    const captured = this.module.capturedByFunction.get(fnId) ?? [];
    if (captured.length === 0) {
      this.emit({ op: 'MAKE_FUNCTION', dst, fnId });
      return;
    }
    const cells = captured.map((bindingId) => {
      const cell = this.cellSlots.get(bindingId);
      if (cell === undefined) {
        throw new Error(`function ${String(fnId)} needs a cell for binding ${String(bindingId)}`);
      }
      return cell;
    });
    const start = this.contiguous(cells);
    this.emit({ op: 'MAKE_CLOSURE', dst, fnId, cellCount: captured.length, cellStartSlot: start });
  }

  writeBinding(binding: BindingInfo, value: number): void {
    if (this.isOuterBinding(binding)) {
      this.emit({
        op: 'STORE_GLOBAL',
        nameConstIdx: this.module.addConstant({ kind: 'string', value: binding.name }),
        src: value,
      });
      return;
    }
    const cell = this.cellSlots.get(binding.id);
    if (cell !== undefined) {
      this.emit({ op: 'CELL_SET', cellSlot: cell, src: value });
      return;
    }
    this.emit({ op: 'MOV', dst: this.slotFor(binding), src: value });
  }

  /**
   * Writes a `for-of` head binding. A per-iteration binding gets a brand new
   * cell so closures from earlier iterations keep the value they saw.
   */
  writeTarget(binding: BindingInfo, value: number, fresh: boolean): void {
    if (this.isOuterBinding(binding)) {
      this.writeBinding(binding, value);
      return;
    }
    const cell = this.cellSlots.get(binding.id);
    if (fresh && cell !== undefined && binding.perIteration) {
      this.emit({ op: 'CELL_NEW', dst: cell, initSrc: value });
      return;
    }
    this.writeBinding(binding, value);
  }

  storeReference(node: AstNode, binding: BindingInfo | undefined, value: number): void {
    if (binding === undefined || this.isOuterBinding(binding)) {
      this.emit({
        op: 'STORE_GLOBAL',
        nameConstIdx: this.module.addConstant({
          kind: 'string',
          value: binding?.name ?? String(node.name),
        }),
        src: value,
      });
      return;
    }
    this.writeBinding(binding, value);
  }

  scopeAt(node: AstNode, kind: 'block' | 'function' | 'catch'): number | undefined {
    const start = startOf(node);
    return this.scopes.scopes.find((entry) => entry.kind === kind && entry.start === start)?.id;
  }

  /**
   * Runs the abrupt actions above `depth`, innermost first, before a jump or
   * return. Each action is popped before it runs, so a new abrupt completion
   * inside one of them still runs the remaining outer actions.
   */
  runAbruptActions(depth = 0): void {
    const removed: AbruptAction[] = [];
    while (this.abruptStack.length > depth && this.reachable) {
      const action = this.abruptStack.pop()!;
      removed.push(action);
      this.runAction(action);
    }
    for (let index = removed.length - 1; index >= 0; index--) {
      this.abruptStack.push(removed[index]!);
    }
  }

  runAction(action: AbruptAction): void {
    if (action.kind === 'finally') {
      this.dispatch.lowerStatement(this, action.body);
      return;
    }
    this.dispatch.lowerIteratorClose(this, action.iterator, action.isAsync, action.closeState, false);
  }

  /** Runs `action` once at the current point, without letting it re-enter itself. */
  runActionOnce(action: AbruptAction): void {
    const index = this.abruptStack.lastIndexOf(action);
    const saved = this.abruptStack.splice(index >= 0 ? index : 0, this.abruptStack.length);
    this.runAction(action);
    this.abruptStack.push(...saved);
  }

  lowerRethrowBlock(block: BasicBlock, action: AbruptAction, exceptionSlot: number): void {
    this.current = block;
    this.reachable = true;
    this.runActionOnce(action);
    if (this.reachable) this.terminate({ op: 'THROW', errSlot: exceptionSlot });
  }

  /** Suspends on `value` and resumes in a fresh block with the settled result. */
  awaitSlot(value: number): number {
    const dst = this.alloc();
    const resumeBlock = this.createBlock();
    this.terminate({
      op: 'AWAIT',
      dstSlot: dst,
      promiseSlot: value,
      resumeBlock: resumeBlock.id,
    });
    this.current = resumeBlock;
    this.reachable = true;
    return dst;
  }

  /**
   * `for await` over the sync fallback awaits each yielded value, matching
   * `AsyncFromSyncIterator`. Values from an async iterator are used as-is.
   */
  awaitIfSync(value: number, syncFallback: number): number {
    const awaitBlock = this.createBlock();
    const readyBlock = this.createBlock();
    const mergeBlock = this.createBlock();
    const result = this.alloc();
    this.terminate({
      op: 'JMP_IF_FALSE',
      condSlot: syncFallback,
      thenBlock: awaitBlock.id,
      elseBlock: readyBlock.id,
    });

    this.current = awaitBlock;
    this.reachable = true;
    const resumed = this.createBlock();
    this.terminate({
      op: 'AWAIT',
      dstSlot: result,
      promiseSlot: value,
      resumeBlock: resumed.id,
    });
    this.current = resumed;
    this.reachable = true;
    this.terminate({ op: 'JMP', targetBlock: mergeBlock.id });

    this.current = readyBlock;
    this.reachable = true;
    this.emit({ op: 'MOV', dst: result, src: value });
    this.terminate({ op: 'JMP', targetBlock: mergeBlock.id });

    this.current = mergeBlock;
    this.reachable = true;
    return result;
  }
}
