import { analyzeScopes, type BindingInfo, type ReferenceInfo, type ScopeGraph } from './scope.js';
import type { BasicBlock, ConstantValue, ExceptionEntry, FunctionIR, IrOp, IrTerminator, ModuleIR } from './types.js';

/**
 * AST to `FunctionIR` for the v0 subset.
 *
 * Supported: expressions, variables and TDZ, control flow including `switch` and
 * labeled jumps, objects/arrays, direct and dynamic calls, closures with cells,
 * `try/catch/finally`, `new` for native constructors, async functions, anonymous
 * function expressions and arrows, destructuring in declarations, parameters,
 * `catch` and assignment, `for-of` and `for await`, template literals, classes
 * with `extends`/`super` over VM classes, rest parameters or rest elements in
 * patterns, named function expressions, `arguments`, and spread in calls,
 * `new`, array literals and object literals. Top-level `await` marks the module
 * entry function async. Tagged templates, `extends null`, class fields, private
 * members, getter/setter, static blocks and `super` assignment are rejected
 * with `UnsupportedSyntaxError`; extending a non-VM constructor is a runtime
 * `TypeError`.
 *
 * Only module source is accepted: module top-level bindings are module-scoped,
 * so mapping them to frame slots is correct.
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

interface JumpTarget {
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

type JumpTargetOptions = Pick<JumpTarget, 'labels' | 'kind' | 'breakBlock' | 'continueBlock'> &
  Partial<Pick<JumpTarget, 'actionDepth' | 'continueDepth'>>;

/**
 * Work that must run when control leaves a region abruptly. `finally` bodies and
 * iterator closes share one stack so their nesting order is preserved.
 */
type AbruptAction =
  | { kind: 'finally'; body: AstNode }
  | { kind: 'close'; iterator: number; isAsync: boolean; closeState: number };

class ModuleBuilder {
  readonly constants: ConstantValue[] = [];
  readonly functions: FunctionIR[] = [];
  readonly functionIdByBinding = new Map<number, number>();
  readonly functionIdByStart = new Map<number, number>();
  readonly reassignedBindings = new Set<number>();
  /** functionId → binding ids captured from an outer function, sorted. */
  readonly capturedByFunction = new Map<number, number[]>();
  /** functionId → binding ids declared here that need a cell. */
  readonly cellBindings = new Map<number, Set<number>>();

  addConstant(value: ConstantValue): number {
    const existing = this.constants.findIndex((entry) => sameConstant(entry, value));
    if (existing >= 0) return existing;
    this.constants.push(value);
    return this.constants.length - 1;
  }
}

class FunctionBuilder {
  private blocks: BasicBlock[] = [];
  private current!: BasicBlock;
  private nextRegister = 0;
  private reachable = true;
  private readonly slots = new Map<number, number>();
  private readonly cellSlots = new Map<number, number>();
  private readonly capturedSlots: number[] = [];
  private readonly exceptions: ExceptionEntry[] = [];
  private readonly abruptStack: AbruptAction[] = [];
  private readonly jumpTargets: JumpTarget[] = [];
  private loopDepthCount = 0;
  private undefinedRegister: number | null = null;
  private undefinedBlock: number | null = null;
  private isAsync = false;
  private isArrow = false;
  /** Parameters destructured by the prologue; they start in TDZ until written. */
  private stagedParams = false;
  private readonly paramTdz = new Set<number>();

  constructor(
    private readonly module: ModuleBuilder,
    private readonly scopes: ScopeGraph,
    private readonly references: Map<number, ReferenceInfo>,
    private readonly bindings: Map<number, BindingInfo>,
    private readonly scopeId: number,
    private readonly functionId: number,
    private readonly capturedBindings: readonly number[],
  ) {
    this.currentScopeId = scopeId;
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
          this.lowerPattern(argument, rest, this.scopeId);
          continue;
        }
        this.lowerPattern(param, index, this.scopeId);
      }
    }
    if (bodyExpression !== undefined) {
      const value = this.lowerExpression(bodyExpression);
      this.terminate({ op: 'RET', valSlot: value });
    } else {
      this.lowerStatements(body);
      if (this.reachable) {
        this.terminate({ op: 'RET', valSlot: this.undefinedSlot() });
      }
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

  // ---- infrastructure -----------------------------------------------------

  private createBlock(): BasicBlock {
    const block: BasicBlock = {
      id: this.blocks.length,
      loopDepth: this.loopDepthCount,
      isHotLoop: false,
      ops: [],
      terminator: { op: 'RET', valSlot: 0 },
    };
    this.blocks.push(block);
    return block;
  }

  private pushJumpTarget(target: JumpTargetOptions): void {
    const depth = this.abruptStack.length;
    this.jumpTargets.push({
      ...target,
      actionDepth: target.actionDepth ?? depth,
      continueDepth: target.continueDepth ?? depth,
    });
    if (target.kind === 'loop') this.loopDepthCount++;
  }

  private popJumpTarget(): void {
    const target = this.jumpTargets.pop();
    if (target?.kind === 'loop') this.loopDepthCount--;
  }

  /** Resolves a labeled or unlabeled jump, innermost target first. */
  private findJumpTarget(label: string | null, isContinue: boolean): JumpTarget | undefined {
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
  private namedFunctionBinding(node: AstNode): BindingInfo | undefined {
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
  private isImmutableNameBinding(binding: BindingInfo): boolean {
    return this.scopes.scopes[binding.scopeId]?.kind === 'function-name';
  }

  private rejectImmutableWrite(node: AstNode, binding: BindingInfo | undefined): void {
    if (binding === undefined) return;
    if (binding.kind === 'const') {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'const reassignment needs a runtime TypeError');
    }
    if (this.isImmutableNameBinding(binding)) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'assignment to a named function expression');
    }
  }

  /** Builds a callable value for `fnId`, supplying captured cells from this frame. */
  private functionValue(fnId: number, dst: number): void {
    const captured = this.module.capturedByFunction.get(fnId) ?? [];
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

  private writeBinding(binding: BindingInfo, value: number): void {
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
  private writeTarget(binding: BindingInfo, value: number, fresh: boolean): void {
    const cell = this.cellSlots.get(binding.id);
    if (fresh && cell !== undefined && binding.perIteration) {
      this.emit({ op: 'CELL_NEW', dst: cell, initSrc: value });
      return;
    }
    this.writeBinding(binding, value);
  }

  private scopeAt(node: AstNode, kind: 'block' | 'function' | 'catch'): number | undefined {
    const start = startOf(node);
    return this.scopes.scopes.find((entry) => entry.kind === kind && entry.start === start)?.id;
  }

  // ---- statements ---------------------------------------------------------

  private lowerStatements(statements: readonly AstNode[]): void {
    for (const statement of statements) {
      if (!this.reachable) return;
      this.lowerStatement(statement);
    }
  }

  private lowerStatement(node: AstNode): void {
    switch (node.type) {
      case 'EmptyStatement':
        return;
      case 'FunctionDeclaration':
        return;
      case 'ClassDeclaration':
        this.lowerClass(node, true);
        return;
      case 'BlockStatement': {
        const blockScope = this.scopeAt(node, 'block');
        if (blockScope === undefined) throw new Error(`no block scope at ${String(startOf(node))}`);
        const previousScope = this.currentScopeId;
        this.currentScopeId = blockScope;
        this.initializeScope(blockScope);
        this.lowerStatements(asNodes(node.body));
        this.currentScopeId = previousScope;
        return;
      }
      case 'ExpressionStatement': {
        const expression = asNode(node.expression);
        if (expression !== undefined) this.lowerExpression(expression);
        return;
      }
      case 'VariableDeclaration':
        this.lowerVariableDeclaration(node);
        return;
      case 'ReturnStatement': {
        const argument = asNode(node.argument);
        const value = argument === undefined ? this.undefinedSlot() : this.lowerExpression(argument);
        this.runAbruptActions();
        if (this.reachable) this.terminate({ op: 'RET', valSlot: value });
        this.reachable = false;
        return;
      }
      case 'IfStatement':
        this.lowerIf(node);
        return;
      case 'SwitchStatement':
        this.lowerSwitch(node);
        return;
      case 'LabeledStatement':
        this.lowerLabeled(node);
        return;
      case 'ThrowStatement': {
        const argument = asNode(node.argument);
        if (argument === undefined) {
          throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing thrown value');
        }
        const value = this.lowerExpression(argument);
        this.terminate({ op: 'THROW', errSlot: value });
        this.reachable = false;
        return;
      }
      case 'TryStatement':
        this.lowerTry(node);
        return;
      case 'WhileStatement':
        this.lowerWhile(node);
        return;
      case 'DoWhileStatement':
        this.lowerDoWhile(node);
        return;
      case 'ForStatement':
        this.lowerFor(node);
        return;
      case 'ForOfStatement':
        this.lowerForOf(node);
        return;
      case 'BreakStatement':
      case 'ContinueStatement': {
        const isContinue = node.type === 'ContinueStatement';
        const labelNode = asNode(node.label);
        const label = labelNode === undefined ? null : String(labelNode.name);
        const target = this.findJumpTarget(label, isContinue);
        if (target === undefined) {
          throw new UnsupportedSyntaxError(
            node.type,
            startOf(node),
            isContinue ? 'continue outside a loop' : 'break outside a loop or switch',
          );
        }
        this.runAbruptActions(isContinue ? target.continueDepth : target.actionDepth);
        if (!this.reachable) return;
        const destination = isContinue ? target.continueBlock : target.breakBlock;
        if (destination === null) {
          throw new UnsupportedSyntaxError(node.type, startOf(node), 'continue target is not a loop');
        }
        this.terminate({ op: 'JMP', targetBlock: destination });
        this.reachable = false;
        return;
      }
      default:
        throw new UnsupportedSyntaxError(node.type, startOf(node), 'not lowered in v0');
    }
  }

  private lowerTry(node: AstNode): void {
    const finalizer = asNode(node.finalizer);
    const handler = asNode(node.handler);
    if (finalizer === undefined && handler === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'try without catch or finally');
    }
    const param = handler === undefined ? undefined : asNode(handler.param);
    if (param !== undefined && param.type === 'RestElement') {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'catch parameter rest element');
    }

    // `finally` is duplicated at each exit rather than run from a shared block.
    // That keeps the runtime free of completion records; it becomes a problem only
    // when `await` lands inside a finalizer (each copy would need a resume point).
    const finallyAction: AbruptAction | undefined =
      finalizer === undefined ? undefined : { kind: 'finally', body: finalizer };
    if (finallyAction !== undefined) this.abruptStack.push(finallyAction);

    const tryEntry = this.createBlock();
    this.terminate({ op: 'JMP', targetBlock: tryEntry.id });
    this.current = tryEntry;
    this.reachable = true;
    const startId = tryEntry.id;
    const body = asNode(node.block);
    if (body !== undefined) this.lowerStatement(body);
    const lastBodyId = this.blocks[this.blocks.length - 1]!.id;

    const catchBlock = handler !== undefined ? this.createBlock() : undefined;
    const rethrowBlock = finalizer !== undefined ? this.createBlock() : undefined;
    const afterBlock = this.createBlock();

    if (this.reachable) {
      if (finallyAction !== undefined) this.runActionOnce(finallyAction);
      this.terminate({ op: 'JMP', targetBlock: afterBlock.id });
    }
    if (finallyAction !== undefined) this.abruptStack.pop();

    let catchBinding: { slot: number; param: AstNode | undefined } | null = null;
    if (catchBlock !== undefined) {
      catchBinding = this.bindCatchBlock(handler!);
      this.exceptions.push({
        tryStartBlock: startId,
        tryEndBlock: lastBodyId,
        catchBlock: catchBlock.id,
        catchSlot: catchBinding?.slot ?? null,
        finallyBlock: null,
      });
    } else if (rethrowBlock !== undefined) {
      const exceptionSlot = this.alloc();
      this.exceptions.push({
        tryStartBlock: startId,
        tryEndBlock: lastBodyId,
        catchBlock: rethrowBlock.id,
        catchSlot: exceptionSlot,
        finallyBlock: null,
      });
      this.lowerRethrowBlock(rethrowBlock, finallyAction!, exceptionSlot);
    }

    if (catchBlock !== undefined) {
      if (finallyAction !== undefined) this.abruptStack.push(finallyAction);
      this.current = catchBlock;
      this.reachable = true;
      const catchScope = this.scopeAt(handler!, 'catch');
      if (catchScope !== undefined) {
        const previousScope = this.currentScopeId;
        this.currentScopeId = catchScope;
        this.initializeScope(catchScope);
        this.currentScopeId = previousScope;
        if (catchBinding?.param !== undefined && catchBinding.param.type !== 'Identifier') {
          this.lowerPattern(catchBinding.param, catchBinding.slot, catchScope);
        }
      }
      const catchBody = asNode(handler!.body);
      if (catchBody !== undefined) this.lowerStatement(catchBody);
      const lastCatchId = this.blocks[this.blocks.length - 1]!.id;
      if (this.reachable) {
        if (finallyAction !== undefined) this.runActionOnce(finallyAction);
        this.terminate({ op: 'JMP', targetBlock: afterBlock.id });
      }
      if (finallyAction !== undefined) {
        this.abruptStack.pop();
        if (rethrowBlock !== undefined) {
          const exceptionSlot = this.alloc();
          this.exceptions.push({
            tryStartBlock: catchBlock.id,
            tryEndBlock: lastCatchId,
            catchBlock: rethrowBlock.id,
            catchSlot: exceptionSlot,
            finallyBlock: null,
          });
          this.lowerRethrowBlock(rethrowBlock, finallyAction, exceptionSlot);
        }
      }
    }

    this.current = afterBlock;
    this.reachable = true;
  }

  /**
   * Runs the abrupt actions above `depth`, innermost first, before a jump or
   * return. Each action is popped before it runs, so a new abrupt completion
   * inside one of them still runs the remaining outer actions.
   */
  private runAbruptActions(depth = 0): void {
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

  private runAction(action: AbruptAction): void {
    if (action.kind === 'finally') {
      this.lowerStatement(action.body);
      return;
    }
    this.lowerIteratorClose(action.iterator, action.isAsync, action.closeState, false);
  }

  /** Runs `action` once at the current point, without letting it re-enter itself. */
  private runActionOnce(action: AbruptAction): void {
    const index = this.abruptStack.lastIndexOf(action);
    const saved = this.abruptStack.splice(index >= 0 ? index : 0, this.abruptStack.length);
    this.runAction(action);
    this.abruptStack.push(...saved);
  }

  private lowerRethrowBlock(block: BasicBlock, action: AbruptAction, exceptionSlot: number): void {
    this.current = block;
    this.reachable = true;
    this.runActionOnce(action);
    if (this.reachable) this.terminate({ op: 'THROW', errSlot: exceptionSlot });
  }

  /** Allocates the slot that receives the thrown value for the handler. */
  private bindCatchBlock(handler: AstNode): { slot: number; param: AstNode | undefined } | null {
    const param = asNode(handler.param);
    if (param === undefined) return null;
    const catchScope = this.scopeAt(handler, 'catch');
    if (catchScope === undefined) {
      throw new UnsupportedSyntaxError(handler.type, startOf(handler), 'missing catch scope');
    }
    if (param.type === 'Identifier') {
      const binding = this.bindingByName(catchScope, String(param.name));
      if (binding === undefined) {
        throw new UnsupportedSyntaxError(handler.type, startOf(handler), 'missing catch binding');
      }
      return { slot: this.slotFor(binding), param };
    }
    // A pattern keeps the raw thrown value here; the handler prologue destructures it.
    return { slot: this.alloc(), param };
  }

  private lowerIf(node: AstNode): void {    const test = this.lowerExpression(asNode(node.test)!);
    const thenBlock = this.createBlock();
    const elseBlock = this.createBlock();
    const joinBlock = this.createBlock();
    this.terminate({
      op: 'JMP_IF_FALSE',
      condSlot: test,
      thenBlock: thenBlock.id,
      elseBlock: elseBlock.id,
    });

    this.current = thenBlock;
    this.reachable = true;
    const consequent = asNode(node.consequent);
    if (consequent !== undefined) this.lowerStatement(consequent);
    const thenFalls = this.reachable;
    if (thenFalls) this.terminate({ op: 'JMP', targetBlock: joinBlock.id });

    this.current = elseBlock;
    this.reachable = true;
    const alternate = asNode(node.alternate);
    if (alternate !== undefined) this.lowerStatement(alternate);
    const elseFalls = this.reachable;
    if (elseFalls) this.terminate({ op: 'JMP', targetBlock: joinBlock.id });

    this.current = joinBlock;
    this.reachable = thenFalls || elseFalls;
  }

  /**
   * `switch` evaluates the discriminant once, then tests cases in source order.
   * Bodies share one block scope and fall through to the next body in source
   * order, matching the spec's jump table shape.
   */
  private lowerSwitch(node: AstNode, labels: readonly string[] = []): void {
    const discriminant = this.lowerExpression(asNode(node.discriminant)!);
    const previousScope = this.currentScopeId;
    const switchScope = this.scopeAt(node, 'block');
    if (switchScope !== undefined) {
      this.currentScopeId = switchScope;
      this.initializeScope(switchScope);
    }

    const cases = asNodes(node.cases);
    const testBlocks = cases.map(() => this.createBlock());
    const bodyBlocks = cases.map(() => this.createBlock());
    const exitBlock = this.createBlock();

    // The default body is the fallback target; every test still runs when it sits
    // before or after the default case.
    let defaultBlock = exitBlock.id;
    for (let index = 0; index < cases.length; index++) {
      if (asNode(cases[index]!.test) === undefined) {
        defaultBlock = bodyBlocks[index]!.id;
        break;
      }
    }

    if (testBlocks.length === 0) {
      this.terminate({ op: 'JMP', targetBlock: exitBlock.id });
    } else {
      this.terminate({ op: 'JMP', targetBlock: testBlocks[0]!.id });
    }

    for (let index = 0; index < cases.length; index++) {
      this.current = testBlocks[index]!;
      this.reachable = true;
      const nextBlock = index + 1 < cases.length ? testBlocks[index + 1]!.id : defaultBlock;
      const test = asNode(cases[index]!.test);
      if (test === undefined) {
        this.terminate({ op: 'JMP', targetBlock: nextBlock });
        continue;
      }
      const value = this.lowerExpression(test);
      const equal = this.alloc();
      this.emit({ op: 'SEQ', dst: equal, a: discriminant, b: value });
      this.terminate({
        op: 'JMP_IF_FALSE',
        condSlot: equal,
        thenBlock: bodyBlocks[index]!.id,
        elseBlock: nextBlock,
      });
    }

    this.pushJumpTarget({
      labels,
      kind: 'switch',
      breakBlock: exitBlock.id,
      continueBlock: null,
    });
    for (let index = 0; index < cases.length; index++) {
      this.current = bodyBlocks[index]!;
      this.reachable = true;
      for (const statement of asNodes(cases[index]!.consequent)) {
        if (!this.reachable) break;
        this.lowerStatement(statement);
      }
      if (this.reachable) {
        const nextBlock = index + 1 < cases.length ? bodyBlocks[index + 1]!.id : exitBlock.id;
        this.terminate({ op: 'JMP', targetBlock: nextBlock });
      }
    }
    this.popJumpTarget();

    this.current = exitBlock;
    this.reachable = true;
    this.currentScopeId = previousScope;
  }

  /**
   * Chains of labels are peeled onto one target. Iteration statements and
   * `switch` accept the labels directly; any other statement gets its own exit.
   */
  private lowerLabeled(node: AstNode): void {
    const labels: string[] = [];
    let inner = node;
    while (inner.type === 'LabeledStatement') {
      const label = asNode(inner.label);
      if (label !== undefined) labels.push(String(label.name));
      const body = asNode(inner.body);
      if (body === undefined) {
        throw new UnsupportedSyntaxError(inner.type, startOf(inner), 'missing labeled statement');
      }
      inner = body;
    }

    switch (inner.type) {
      case 'WhileStatement':
        this.lowerWhile(inner, labels);
        return;
      case 'DoWhileStatement':
        this.lowerDoWhile(inner, labels);
        return;
      case 'ForStatement':
        this.lowerFor(inner, labels);
        return;
      case 'ForOfStatement':
        this.lowerForOf(inner, labels);
        return;
      case 'SwitchStatement':
        this.lowerSwitch(inner, labels);
        return;
      default: {
        const exitBlock = this.createBlock();
        this.pushJumpTarget({
          labels,
          kind: 'label',
          breakBlock: exitBlock.id,
          continueBlock: null,
        });
        this.lowerStatement(inner);
        this.popJumpTarget();
        if (this.reachable) this.terminate({ op: 'JMP', targetBlock: exitBlock.id });
        this.current = exitBlock;
        this.reachable = true;
      }
    }
  }

  private lowerWhile(node: AstNode, labels: readonly string[] = []): void {
    const testBlock = this.createBlock();
    const bodyBlock = this.createBlock();
    const exitBlock = this.createBlock();
    this.terminate({ op: 'JMP', targetBlock: testBlock.id });

    this.current = testBlock;
    this.reachable = true;
    const test = this.lowerExpression(asNode(node.test)!);
    this.terminate({
      op: 'JMP_IF_FALSE',
      condSlot: test,
      thenBlock: bodyBlock.id,
      elseBlock: exitBlock.id,
    });

    this.current = bodyBlock;
    this.reachable = true;
    this.pushJumpTarget({
      labels,
      kind: 'loop',
      breakBlock: exitBlock.id,
      continueBlock: testBlock.id,
    });
    const body = asNode(node.body);
    if (body !== undefined) this.lowerStatement(body);
    this.popJumpTarget();
    if (this.reachable) this.terminate({ op: 'JMP', targetBlock: testBlock.id });

    this.current = exitBlock;
    this.reachable = true;
  }

  private lowerDoWhile(node: AstNode, labels: readonly string[] = []): void {
    const bodyBlock = this.createBlock();
    const testBlock = this.createBlock();
    const exitBlock = this.createBlock();
    this.terminate({ op: 'JMP', targetBlock: bodyBlock.id });

    this.current = bodyBlock;
    this.reachable = true;
    this.pushJumpTarget({
      labels,
      kind: 'loop',
      breakBlock: exitBlock.id,
      continueBlock: testBlock.id,
    });
    const body = asNode(node.body);
    if (body !== undefined) this.lowerStatement(body);
    this.popJumpTarget();
    if (this.reachable) this.terminate({ op: 'JMP', targetBlock: testBlock.id });

    this.current = testBlock;
    this.reachable = true;
    const test = this.lowerExpression(asNode(node.test)!);
    this.terminate({
      op: 'JMP_IF_FALSE',
      condSlot: test,
      thenBlock: bodyBlock.id,
      elseBlock: exitBlock.id,
    });

    this.current = exitBlock;
    this.reachable = true;
  }

  private lowerFor(node: AstNode, labels: readonly string[] = []): void {
    const previousScope = this.currentScopeId;
    const loopScope = this.scopeAt(node, 'block');
    if (loopScope !== undefined) {
      this.currentScopeId = loopScope;
      this.initializeScope(loopScope);
    }

    const init = asNode(node.init);
    if (init !== undefined) {
      if (init.type === 'VariableDeclaration') this.lowerVariableDeclaration(init);
      else this.lowerExpression(init);
    }

    const testBlock = this.createBlock();
    const bodyBlock = this.createBlock();
    const copyBlock = this.createBlock();
    const updateBlock = this.createBlock();
    const exitBlock = this.createBlock();
    this.terminate({ op: 'JMP', targetBlock: testBlock.id });

    this.current = testBlock;
    this.reachable = true;
    const test = asNode(node.test);
    if (test === undefined) {
      this.terminate({ op: 'JMP', targetBlock: bodyBlock.id });
    } else {
      const value = this.lowerExpression(test);
      this.terminate({
        op: 'JMP_IF_FALSE',
        condSlot: value,
        thenBlock: bodyBlock.id,
        elseBlock: exitBlock.id,
      });
    }

    this.current = bodyBlock;
    this.reachable = true;
    this.pushJumpTarget({
      labels,
      kind: 'loop',
      breakBlock: exitBlock.id,
      continueBlock: copyBlock.id,
    });
    const body = asNode(node.body);
    if (body !== undefined) this.lowerStatement(body);
    this.popJumpTarget();
    if (this.reachable) this.terminate({ op: 'JMP', targetBlock: copyBlock.id });

    // Per-iteration bindings get a fresh cell holding the pre-update value, so
    // closures captured in the body keep the value they saw.
    this.current = copyBlock;
    this.reachable = true;
    if (loopScope !== undefined) {
      for (const binding of this.scopes.bindings) {
        if (binding.scopeId !== loopScope || !binding.perIteration) continue;
        const cell = this.cellSlots.get(binding.id);
        if (cell === undefined) continue;
        const value = this.alloc();
        this.emit({ op: 'CELL_GET', dst: value, cellSlot: cell });
        this.emit({ op: 'CELL_NEW', dst: cell, initSrc: value });
      }
    }
    this.terminate({ op: 'JMP', targetBlock: updateBlock.id });

    this.current = updateBlock;
    this.reachable = true;
    const update = asNode(node.update);
    if (update !== undefined) this.lowerExpression(update);
    this.terminate({ op: 'JMP', targetBlock: testBlock.id });

    this.current = exitBlock;
    this.reachable = true;
    this.currentScopeId = previousScope;
  }

  /**
   * `for (x of iterable)` and `for await (x of iterable)`.
   *
   * The iterator is obtained once; `next()` is looked up through `CALL_METHOD`
   * on every step. `for await` awaits each step and, on the sync fallback,
   * awaits the yielded value like `AsyncFromSyncIterator`. Leaving the loop
   * early does not call `iterator.return()`, which is a known divergence.
   */
  private lowerForOf(node: AstNode, labels: readonly string[] = []): void {
    const isAwait = node.await === true;
    if (isAwait && !this.isAsync) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'for await outside an async function');
    }
    const right = asNode(node.right);
    const left = asNode(node.left);
    if (right === undefined || left === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'for-of needs a head and an iterable');
    }

    const previousScope = this.currentScopeId;
    const loopScope = this.scopeAt(node, 'block');
    // The head bindings exist in TDZ while the iterable expression runs, so
    // `for (const x of [x])` throws like native code.
    if (loopScope !== undefined) this.initializeScope(loopScope);
    const iterable = this.lowerExpression(right);

    let iterator: number;
    let syncFallback: number | null = null;
    if (isAwait) {
      const selected = this.lowerAsyncIterator(iterable);
      iterator = selected.iterator;
      syncFallback = selected.syncFallback;
    } else {
      iterator = this.lowerSyncIterator(iterable);
    }

    // Falsy until an iterator close starts; the throw handler checks it so a
    // close that throws is never retried.
    const closeState = this.alloc();
    this.emit({
      op: 'CONST',
      dst: closeState,
      constIdx: this.module.addConstant({ kind: 'boolean', value: false }),
    });

    const testBlock = this.createBlock();
    const bodyBlock = this.createBlock();
    const exitBlock = this.createBlock();
    this.terminate({ op: 'JMP', targetBlock: testBlock.id });

    this.current = testBlock;
    this.reachable = true;
    const step = this.alloc();
    this.emit({
      op: 'CALL_METHOD',
      dst: step,
      obj: iterator,
      key: this.constantSlot({ kind: 'string', value: 'next' }),
      argCount: 0,
      argStartSlot: this.contiguous([]),
    });
    // `for await` awaits the result of `next()` for async and sync iterators.
    const resolved = isAwait ? this.awaitSlot(step) : step;
    const done = this.alloc();
    this.emit({
      op: 'GET_PROP',
      dst: done,
      obj: resolved,
      key: this.constantSlot({ kind: 'string', value: 'done' }),
    });
    this.terminate({
      op: 'JMP_IF_FALSE',
      condSlot: done,
      thenBlock: exitBlock.id,
      elseBlock: bodyBlock.id,
    });

    this.current = bodyBlock;
    this.reachable = true;
    const element = this.alloc();
    this.emit({
      op: 'GET_PROP',
      dst: element,
      obj: resolved,
      key: this.constantSlot({ kind: 'string', value: 'value' }),
    });
    const elementValue =
      syncFallback === null ? element : this.awaitIfSync(element, syncFallback);
    this.currentScopeId = loopScope ?? previousScope;
    this.lowerForOfHead(left, elementValue, loopScope);

    const close: AbruptAction = { kind: 'close', iterator, isAsync: isAwait, closeState };
    const actionDepth = this.abruptStack.length;
    this.abruptStack.push(close);
    this.pushJumpTarget({
      labels,
      kind: 'loop',
      breakBlock: exitBlock.id,
      continueBlock: testBlock.id,
      actionDepth,
      continueDepth: actionDepth + 1,
    });
    const body = asNode(node.body);
    if (body !== undefined) this.lowerStatement(body);
    this.popJumpTarget();
    this.abruptStack.pop();
    if (this.reachable) this.terminate({ op: 'JMP', targetBlock: testBlock.id });

    // A throw from the head or body closes the iterator. `next()` runs in the
    // test block, outside this range, and must not close (native behavior).
    const bodyLastId = this.blocks[this.blocks.length - 1]!.id;
    const closeCatch = this.createBlock();
    const skipBlock = this.createBlock();
    const closeBlock = this.createBlock();
    const exceptionSlot = this.alloc();
    this.exceptions.push({
      tryStartBlock: bodyBlock.id,
      tryEndBlock: bodyLastId,
      catchBlock: closeCatch.id,
      catchSlot: exceptionSlot,
      finallyBlock: null,
    });
    this.current = closeCatch;
    this.reachable = true;
    // A close that throws on the normal path can land here; `closeState` keeps
    // `return()` from being called a second time.
    this.terminate({
      op: 'JMP_IF_FALSE',
      condSlot: closeState,
      thenBlock: skipBlock.id,
      elseBlock: closeBlock.id,
    });
    this.current = closeBlock;
    this.reachable = true;
    this.lowerIteratorCloseSwallowing(iterator, isAwait, closeState);
    this.terminate({ op: 'JMP', targetBlock: skipBlock.id });
    this.current = skipBlock;
    this.reachable = true;
    this.terminate({ op: 'THROW', errSlot: exceptionSlot });

    this.current = exitBlock;
    this.reachable = true;
    this.currentScopeId = previousScope;
  }

  /** Loads the `Symbol` constructor into a fresh slot. */
  private loadSymbolGlobal(): number {
    const slot = this.alloc();
    this.emit({
      op: 'LOAD_GLOBAL',
      dst: slot,
      nameConstIdx: this.module.addConstant({ kind: 'string', value: 'Symbol' }),
    });
    return slot;
  }

  /** `iterable[Symbol.iterator]()` for `for-of`. */
  private lowerSyncIterator(iterable: number): number {
    const builtinSymbol = this.loadSymbolGlobal();
    const iteratorKey = this.alloc();
    this.emit({
      op: 'GET_PROP',
      dst: iteratorKey,
      obj: builtinSymbol,
      key: this.constantSlot({ kind: 'string', value: 'iterator' }),
    });
    const iterator = this.alloc();
    this.emit({
      op: 'CALL_METHOD',
      dst: iterator,
      obj: iterable,
      key: iteratorKey,
      argCount: 0,
      argStartSlot: this.contiguous([]),
    });
    return iterator;
  }

  /**
   * Picks `iterable[Symbol.asyncIterator]()` when present and otherwise falls
   * back to `Symbol.iterator`. The fallback flag drives the extra value await
   * that `AsyncFromSyncIterator` performs.
   */
  private lowerAsyncIterator(iterable: number): { iterator: number; syncFallback: number } {
    const builtinSymbol = this.loadSymbolGlobal();
    const asyncKey = this.alloc();
    this.emit({
      op: 'GET_PROP',
      dst: asyncKey,
      obj: builtinSymbol,
      key: this.constantSlot({ kind: 'string', value: 'asyncIterator' }),
    });
    const asyncMethod = this.alloc();
    this.emit({ op: 'GET_PROP', dst: asyncMethod, obj: iterable, key: asyncKey });
    const isNull = this.alloc();
    this.emit({
      op: 'EQ',
      dst: isNull,
      a: asyncMethod,
      b: this.constantSlot({ kind: 'null' }),
    });

    const emptyArgs = this.alloc();
    this.emit({ op: 'ARR_NEW', dst: emptyArgs, count: 0, startSlot: this.contiguous([]) });
    const iterator = this.alloc();
    const syncFallback = this.alloc();
    const syncBlock = this.createBlock();
    const asyncBlock = this.createBlock();
    const mergeBlock = this.createBlock();
    this.terminate({
      op: 'JMP_IF_FALSE',
      condSlot: isNull,
      thenBlock: syncBlock.id,
      elseBlock: asyncBlock.id,
    });

    this.current = syncBlock;
    this.reachable = true;
    const syncKey = this.alloc();
    this.emit({
      op: 'GET_PROP',
      dst: syncKey,
      obj: builtinSymbol,
      key: this.constantSlot({ kind: 'string', value: 'iterator' }),
    });
    const syncMethod = this.alloc();
    this.emit({ op: 'GET_PROP', dst: syncMethod, obj: iterable, key: syncKey });
    this.emit({
      op: 'CALL_ARGS',
      dst: iterator,
      callee: syncMethod,
      thisVal: iterable,
      args: emptyArgs,
    });
    this.emit({
      op: 'CONST',
      dst: syncFallback,
      constIdx: this.module.addConstant({ kind: 'boolean', value: true }),
    });
    this.terminate({ op: 'JMP', targetBlock: mergeBlock.id });

    this.current = asyncBlock;
    this.reachable = true;
    this.emit({
      op: 'CALL_ARGS',
      dst: iterator,
      callee: asyncMethod,
      thisVal: iterable,
      args: emptyArgs,
    });
    this.emit({
      op: 'CONST',
      dst: syncFallback,
      constIdx: this.module.addConstant({ kind: 'boolean', value: false }),
    });
    this.terminate({ op: 'JMP', targetBlock: mergeBlock.id });

    this.current = mergeBlock;
    this.reachable = true;
    return { iterator, syncFallback };
  }

  /**
   * Calls `iterator.return()` for an abrupt loop exit. A missing method is a
   * no-op; `for await` awaits the result. Normal exits additionally require an
   * object result, which `REQUIRE_OBJECT` enforces.
   */
  private lowerIteratorClose(
    iterator: number,
    isAsync: boolean,
    closeState: number,
    ignoreErrors: boolean,
  ): void {
    // Mark the close as started before lookup so a throwing getter or call is
    // never followed by a second attempt from the loop's throw handler.
    this.emit({
      op: 'CONST',
      dst: closeState,
      constIdx: this.module.addConstant({ kind: 'boolean', value: true }),
    });
    const method = this.alloc();
    this.emit({
      op: 'GET_PROP',
      dst: method,
      obj: iterator,
      key: this.constantSlot({ kind: 'string', value: 'return' }),
    });
    const isNull = this.alloc();
    this.emit({ op: 'EQ', dst: isNull, a: method, b: this.constantSlot({ kind: 'null' }) });

    const skipBlock = this.createBlock();
    const callBlock = this.createBlock();
    const mergeBlock = this.createBlock();
    this.terminate({
      op: 'JMP_IF_FALSE',
      condSlot: isNull,
      thenBlock: skipBlock.id,
      elseBlock: callBlock.id,
    });

    this.current = callBlock;
    this.reachable = true;
    const emptyArgs = this.alloc();
    this.emit({ op: 'ARR_NEW', dst: emptyArgs, count: 0, startSlot: this.contiguous([]) });
    const result = this.alloc();
    this.emit({
      op: 'CALL_ARGS',
      dst: result,
      callee: method,
      thisVal: iterator,
      args: emptyArgs,
    });
    const returned = isAsync ? this.awaitSlot(result) : result;
    if (!ignoreErrors) this.emit({ op: 'REQUIRE_OBJECT', src: returned });
    this.terminate({ op: 'JMP', targetBlock: mergeBlock.id });

    this.current = skipBlock;
    this.reachable = true;
    this.terminate({ op: 'JMP', targetBlock: mergeBlock.id });

    this.current = mergeBlock;
    this.reachable = true;
  }

  /**
   * Closes the iterator on the throw path. Errors thrown by `return()` itself are
   * swallowed so the original exception survives.
   */
  private lowerIteratorCloseSwallowing(
    iterator: number,
    isAsync: boolean,
    closeState: number,
  ): void {
    const startId = this.current.id;
    this.lowerIteratorClose(iterator, isAsync, closeState, true);
    const lastId = this.blocks[this.blocks.length - 1]!.id;
    const afterBlock = this.createBlock();
    this.terminate({ op: 'JMP', targetBlock: afterBlock.id });
    const swallowBlock = this.createBlock();
    this.exceptions.push({
      tryStartBlock: startId,
      tryEndBlock: lastId,
      catchBlock: swallowBlock.id,
      catchSlot: null,
      finallyBlock: null,
    });
    this.current = swallowBlock;
    this.reachable = true;
    this.terminate({ op: 'JMP', targetBlock: afterBlock.id });
    this.current = afterBlock;
    this.reachable = true;
  }

  private lowerForOfHead(left: AstNode, value: number, loopScope: number | undefined): void {
    if (left.type !== 'VariableDeclaration') {
      // Assignment form: identifiers, members and patterns over existing bindings.
      this.lowerAssignmentPattern(left, value);
      return;
    }

    const kind = left.kind;
    if (kind !== 'var' && kind !== 'let' && kind !== 'const') {
      throw new UnsupportedSyntaxError(left.type, startOf(left), `declaration kind ${String(kind)}`);
    }
    const scopeId = kind === 'var' ? this.scopeId : (loopScope ?? this.currentScopeId);
    for (const declarator of asNodes(left.declarations)) {
      const id = asNode(declarator.id);
      if (id === undefined) {
        throw new UnsupportedSyntaxError(left.type, startOf(left), 'missing for-of binding');
      }
      if (asNode(declarator.init) !== undefined) {
        throw new UnsupportedSyntaxError(left.type, startOf(left), 'for-of binding initializer');
      }
      this.lowerPattern(id, value, scopeId, true);
    }
  }

  private currentScopeId = 0;

  private lowerVariableDeclaration(node: AstNode): void {
    const kind = node.kind;
    if (kind !== 'var' && kind !== 'let' && kind !== 'const') {
      throw new UnsupportedSyntaxError(node.type, startOf(node), `declaration kind ${String(kind)}`);
    }
    const targetScope = kind === 'var' ? this.scopeId : this.currentScopeId;
    for (const declarator of asNodes(node.declarations)) {
      const id = asNode(declarator.id);
      if (id === undefined) {
        throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing declarator');
      }
      const init = asNode(declarator.init);
      if (id.type === 'Identifier') {
        const binding = this.bindingByName(targetScope, String(id.name));
        if (binding === undefined) {
          throw new UnsupportedSyntaxError(node.type, startOf(node), `no binding for ${String(id.name)}`);
        }
        if (init !== undefined) {
          const value = this.lowerExpression(init);
          this.writeBinding(binding, value);
        } else if (kind !== 'var') {
          this.writeBinding(binding, this.undefinedSlot());
        }
        continue;
      }
      if (init === undefined) {
        throw new UnsupportedSyntaxError(node.type, startOf(node), 'destructuring declaration needs an initializer');
      }
      this.lowerPattern(id, this.lowerExpression(init), targetScope);
    }
  }

  /**
   * Writes a binding pattern from an already evaluated value.
   *
   * Array patterns index the source instead of running the iterator protocol:
   * arrays, strings and array-likes match, arbitrary iterables do not. Rest
   * elements slice from the same numeric index.
   */
  private lowerPattern(pattern: AstNode, value: number, scopeId: number, fresh = false): void {
    this.walkPattern(pattern, value, (target, held) => {
      if (target.type !== 'Identifier') {
        throw new UnsupportedSyntaxError(target.type, startOf(target), 'unsupported binding pattern');
      }
      const binding = this.bindingByName(scopeId, String(target.name));
      if (binding === undefined) {
        throw new UnsupportedSyntaxError(target.type, startOf(target), `no binding for ${String(target.name)}`);
      }
      this.writeTarget(binding, held, fresh);
    });
  }

  /** Writes an assignment pattern: identifiers and members, no declarations. */
  private lowerAssignmentPattern(pattern: AstNode, value: number): void {
    this.walkPattern(pattern, value, (target, held) => this.writeAssignmentTarget(target, held));
  }

  /**
   * Walks the shape of a pattern, reading each level from the source value and
   * handing the leaves to `write`. Defaults stay lazy because `defaultedValue`
   * branches before the leaf is reached.
   */
  private walkPattern(
    pattern: AstNode,
    value: number,
    write: (target: AstNode, value: number) => void,
  ): void {
    switch (pattern.type) {
      case 'AssignmentPattern':
        this.walkPattern(this.patternTail(pattern), this.defaultedValue(pattern, value), write);
        return;
      case 'ObjectPattern': {
        const keys: number[] = [];
        for (const property of asNodes(pattern.properties)) {
          if (property.type === 'RestElement') {
            const target = asNode(property.argument);
            if (target === undefined) {
              throw new UnsupportedSyntaxError(property.type, startOf(property), 'missing rest target');
            }
            const exclusions = this.alloc();
            this.emit({
              op: 'ARR_NEW',
              dst: exclusions,
              count: keys.length,
              startSlot: this.contiguous(keys),
            });
            const rest = this.alloc();
            this.emit({ op: 'OBJECT_REST', dst: rest, src: value, exclusions });
            this.walkPattern(target, rest, write);
            return;
          }
          if (property.type !== 'Property') {
            throw new UnsupportedSyntaxError(property.type, startOf(property), 'unsupported object pattern entry');
          }
          const key =
            property.computed === true
              ? this.lowerExpression(asNode(property.key)!)
              : this.propertyKey(asNode(property.key));
          keys.push(key);
          const held = this.alloc();
          this.emit({ op: 'GET_PROP', dst: held, obj: value, key });
          const target = asNode(property.value);
          if (target === undefined) {
            throw new UnsupportedSyntaxError(property.type, startOf(property), 'missing pattern target');
          }
          this.walkPattern(target, held, write);
        }
        return;
      }
      case 'ArrayPattern': {
        const rawElements = pattern.elements;
        const elements = Array.isArray(rawElements) ? rawElements : [];
        for (let index = 0; index < elements.length; index++) {
          const element = asNode(elements[index]);
          if (element === undefined) continue;
          if (element.type === 'RestElement') {
            const target = asNode(element.argument);
            if (target === undefined) {
              throw new UnsupportedSyntaxError(element.type, startOf(element), 'missing rest target');
            }
            const rest = this.alloc();
            this.emit({ op: 'ARRAY_REST', dst: rest, src: value, start: index });
            this.walkPattern(target, rest, write);
            return;
          }
          const held = this.alloc();
          this.emit({
            op: 'GET_PROP',
            dst: held,
            obj: value,
            key: this.constantSlot({ kind: 'number', value: index }),
          });
          this.walkPattern(element, held, write);
        }
        return;
      }
      case 'RestElement':
        throw new UnsupportedSyntaxError(pattern.type, startOf(pattern), 'rest element');
      default:
        write(pattern, value);
    }
  }

  private writeAssignmentTarget(target: AstNode, value: number): void {
    if (target.type === 'MemberExpression') {
      if (target.optional === true) {
        throw new UnsupportedSyntaxError(target.type, startOf(target), 'optional chaining');
      }
      const object = this.lowerExpression(asNode(target.object)!);
      const key = this.memberKey(target);
      this.emit({ op: 'SET_PROP', obj: object, key, val: value });
      return;
    }
    if (target.type !== 'Identifier') {
      throw new UnsupportedSyntaxError(target.type, startOf(target), 'assignment target must be an identifier or member');
    }
    const reference = this.references.get(startOf(target));
    if (reference === undefined) {
      throw new UnsupportedSyntaxError(target.type, startOf(target), 'no reference recorded');
    }
    const binding = reference.bindingId === null ? undefined : this.bindings.get(reference.bindingId);
    this.rejectImmutableWrite(target, binding);
    this.storeReference(target, binding, value);
  }

  /** `left = right`: the right side runs only when the value is undefined. */
  private defaultedValue(pattern: AstNode, value: number): number {
    const fallback = asNode(pattern.right);
    if (fallback === undefined) {
      throw new UnsupportedSyntaxError(pattern.type, startOf(pattern), 'missing default value');
    }
    const isUndefined = this.alloc();
    this.emit({ op: 'SEQ', dst: isUndefined, a: value, b: this.undefinedSlot() });
    const useDefault = this.createBlock();
    const useValue = this.createBlock();
    const join = this.createBlock();
    this.terminate({
      op: 'JMP_IF_FALSE',
      condSlot: isUndefined,
      thenBlock: useDefault.id,
      elseBlock: useValue.id,
    });

    this.current = useDefault;
    this.reachable = true;
    const result = this.alloc();
    const computed = this.lowerExpression(fallback);
    this.emit({ op: 'MOV', dst: result, src: computed });
    this.terminate({ op: 'JMP', targetBlock: join.id });

    this.current = useValue;
    this.reachable = true;
    this.emit({ op: 'MOV', dst: result, src: value });
    this.terminate({ op: 'JMP', targetBlock: join.id });

    this.current = join;
    this.reachable = true;
    return result;
  }

  private patternTail(pattern: AstNode): AstNode {
    const left = asNode(pattern.left);
    if (left === undefined) {
      throw new UnsupportedSyntaxError(pattern.type, startOf(pattern), 'missing default target');
    }
    return left;
  }

  // ---- expressions --------------------------------------------------------

  private lowerExpression(node: AstNode): number {
    switch (node.type) {
      case 'Literal':
        return this.lowerLiteral(node);
      case 'Identifier':
        return this.lowerIdentifier(node);
      case 'UnaryExpression':
        return this.lowerUnary(node);
      case 'BinaryExpression':
        return this.lowerBinary(node);
      case 'LogicalExpression':
        return this.lowerLogical(node);
      case 'ConditionalExpression':
        return this.lowerConditional(node);
      case 'AssignmentExpression':
        return this.lowerAssignment(node);
      case 'UpdateExpression':
        return this.lowerUpdate(node);
      case 'CallExpression':
        return this.lowerCall(node);
      case 'NewExpression':
        return this.lowerNew(node);
      case 'AwaitExpression':
        return this.lowerAwait(node);
      case 'TemplateLiteral':
        return this.lowerTemplate(node);
      case 'TaggedTemplateExpression':
        throw new UnsupportedSyntaxError(node.type, startOf(node), 'tagged template');
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        const fnId = this.module.functionIdByStart.get(startOf(node));
        if (fnId === undefined) {
          throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing function id');
        }
        const dst = this.alloc();
        const nameBinding = this.namedFunctionBinding(node);
        if (nameBinding === undefined) {
          this.functionValue(fnId, dst);
          return dst;
        }
        // Each evaluation owns its name cell, so distinct evaluations never share
        // a self-reference. The cell exists before the closure so captures align.
        const cell = this.alloc();
        this.emit({ op: 'CELL_NEW', dst: cell, initSrc: this.undefinedSlot() });
        this.cellSlots.set(nameBinding.id, cell);
        this.functionValue(fnId, dst);
        this.emit({ op: 'CELL_SET', cellSlot: cell, src: dst });
        return dst;
      }
      case 'ClassExpression':
        return this.lowerClass(node, false);
      case 'ObjectExpression':
        return this.lowerObject(node);
      case 'ArrayExpression':
        return this.lowerArray(node);
      case 'MemberExpression':
        return this.lowerMember(node);
      case 'ThisExpression': {
        const dst = this.alloc();
        this.emit({ op: 'GET_THIS', dst });
        return dst;
      }
      default:
        throw new UnsupportedSyntaxError(node.type, startOf(node), 'not lowered in v0');
    }
  }

  private contiguous(values: readonly number[]): number {
    // Reserve the whole window: later `alloc()` calls must not reuse these slots.
    const start = this.alloc();
    for (let index = 1; index < values.length; index++) this.alloc();
    values.forEach((value, index) => {
      this.emit({ op: 'MOV', dst: start + index, src: value });
    });
    return start;
  }

  private propertyKey(node: AstNode | undefined): number {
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

  private memberKey(member: AstNode): number {
    if (member.computed === true) return this.lowerExpression(asNode(member.property)!);
    return this.propertyKey(asNode(member.property));
  }

  private lowerObject(node: AstNode): number {
    const dst = this.alloc();
    this.emit({ op: 'OBJ_NEW', dst });
    for (const property of asNodes(node.properties)) {
      if (property.type === 'SpreadElement') {
        const source = this.lowerExpression(asNode(property.argument)!);
        this.emit({ op: 'OBJ_SPREAD', obj: dst, src: source });
        continue;
      }
      if (property.type !== 'Property') {
        throw new UnsupportedSyntaxError(property.type, startOf(property), 'unsupported property');
      }
      if (property.kind !== 'init') {
        throw new UnsupportedSyntaxError(property.type, startOf(property), `${String(property.kind)} property`);
      }
      if (property.method === true) {
        throw new UnsupportedSyntaxError(property.type, startOf(property), 'method shorthand');
      }
      const key =
        property.computed === true
          ? this.lowerExpression(asNode(property.key)!)
          : this.propertyKey(asNode(property.key));
      const value = this.lowerExpression(asNode(property.value)!);
      this.emit({ op: 'SET_PROP', obj: dst, key, val: value });
    }
    return dst;
  }

  private lowerArray(node: AstNode): number {
    const rawElements = node.elements;
    const elements = asNodes(rawElements);
    if (Array.isArray(rawElements) && rawElements.length !== elements.length) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'array hole');
    }
    // Without spread the elements fit one contiguous window; keep that path.
    if (!elements.some((element) => element.type === 'SpreadElement')) {
      const values = elements.map((element) => this.lowerExpression(element));
      const start = this.contiguous(values);
      const dst = this.alloc();
      this.emit({ op: 'ARR_NEW', dst, count: values.length, startSlot: start });
      return dst;
    }
    const dst = this.alloc();
    this.emit({ op: 'ARR_NEW', dst, count: 0, startSlot: this.contiguous([]) });
    for (const element of elements) {
      if (element.type === 'SpreadElement') {
        const source = this.lowerExpression(asNode(element.argument)!);
        this.appendIterable(dst, source);
        continue;
      }
      const value = this.lowerExpression(element);
      this.emit({ op: 'ARR_PUSH', array: dst, src: value });
    }
    return dst;
  }

  private lowerMember(node: AstNode): number {
    if (node.optional === true) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'optional chaining');
    }
    const object = asNode(node.object);
    if (object !== undefined && object.type === 'Super') {
      const key = this.memberKey(node);
      const dst = this.alloc();
      this.emit({ op: 'GET_SUPER', dst, key });
      return dst;
    }
    const target = this.lowerExpression(object!);
    const key = this.memberKey(node);
    const dst = this.alloc();
    this.emit({ op: 'GET_PROP', dst, obj: target, key });
    return dst;
  }

  private lowerLiteral(node: AstNode): number {
    if (typeof node.bigint === 'string') {
      return this.constantSlot({ kind: 'bigint', value: node.bigint });
    }
    const regex = node.regex;
    if (regex !== null && typeof regex === 'object' && 'pattern' in regex) {
      const record = regex as { pattern?: unknown; flags?: unknown };
      return this.constantSlot({
        kind: 'regexp',
        pattern: String(record.pattern ?? ''),
        flags: String(record.flags ?? ''),
      });
    }
    const value = node.value;
    if (value === null) return this.constantSlot({ kind: 'null' });
    if (typeof value === 'boolean') return this.constantSlot({ kind: 'boolean', value });
    if (typeof value === 'number') return this.constantSlot({ kind: 'number', value });
    if (typeof value === 'string') return this.constantSlot({ kind: 'string', value });
    throw new UnsupportedSyntaxError(node.type, startOf(node), 'unsupported literal');
  }

  private constantSlot(value: ConstantValue): number {
    const slot = this.alloc();
    this.emit({ op: 'CONST', dst: slot, constIdx: this.module.addConstant(value) });
    return slot;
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
      this.emit({
        op: 'LOAD_GLOBAL',
        dst,
        nameConstIdx: this.module.addConstant({ kind: 'string', value: name }),
      });
      return dst;
    }
    const binding = this.bindings.get(reference.bindingId);
    if (binding === undefined) throw new Error(`unknown binding ${String(reference.bindingId)}`);
    const cell = this.cellSlots.get(binding.id);
    if (cell !== undefined) {
      const dst = this.alloc();
      this.emit({ op: 'CELL_GET', dst, cellSlot: cell });
      return dst;
    }
    const source = this.slotFor(binding);
    if (binding.tdz || this.paramTdz.has(binding.id)) {
      this.emit({ op: 'CHECK_TDZ', src: source });
    }
    // Copy into a fresh register: a later write must not change a value already read.
    const dst = this.alloc();
    this.emit({ op: 'MOV', dst, src: source });
    return dst;
  }

  private lowerUnary(node: AstNode): number {
    const operator = String(node.operator);
    const argument = asNode(node.argument);
    if (argument === undefined) throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing operand');
    if (operator === 'void') {
      this.lowerExpression(argument);
      return this.constantSlot({ kind: 'undefined' });
    }
    if (operator === 'delete') {
      if (argument.type !== 'MemberExpression') {
        throw new UnsupportedSyntaxError(node.type, startOf(node), 'delete of a non-member');
      }
      const object = this.lowerExpression(asNode(argument.object)!);
      const key = this.memberKey(argument);
      const dst = this.alloc();
      this.emit({ op: 'DEL_PROP', dst, obj: object, key });
      return dst;
    }
    if (operator === 'typeof' && argument.type === 'Identifier') {
      const reference = this.references.get(startOf(argument));
      if (reference !== undefined && reference.bindingId === null) {
        const dst = this.alloc();
        this.emit({
          op: 'TYPEOF_GLOBAL',
          dst,
          nameConstIdx: this.module.addConstant({ kind: 'string', value: String(argument.name) }),
        });
        return dst;
      }
    }
    const opcode = UNARY_OP[operator];
    if (opcode === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), `unary operator ${operator}`);
    }
    const operand = this.lowerExpression(argument);
    const dst = this.alloc();
    this.emit({ op: opcode, dst, src: operand } as IrOp);
    return dst;
  }

  private lowerBinary(node: AstNode): number {
    const operator = String(node.operator);
    if (operator === 'in') {
      const key = this.lowerExpression(asNode(node.left)!);
      const object = this.lowerExpression(asNode(node.right)!);
      const dst = this.alloc();
      this.emit({ op: 'IN', dst, key, obj: object });
      return dst;
    }
    const opcode = BINARY_OP[operator];
    if (opcode === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), `binary operator ${operator}`);
    }
    const left = this.lowerExpression(asNode(node.left)!);
    const right = this.lowerExpression(asNode(node.right)!);
    const dst = this.alloc();
    this.emit({ op: opcode, dst, a: left, b: right } as IrOp);
    return dst;
  }

  private lowerLogical(node: AstNode): number {
    const operator = String(node.operator);
    if (operator !== '&&' && operator !== '||' && operator !== '??') {
      throw new UnsupportedSyntaxError(node.type, startOf(node), `logical operator ${operator}`);
    }
    const left = this.lowerExpression(asNode(node.left)!);
    const result = this.alloc();
    const takeLeft = this.createBlock();
    const takeRight = this.createBlock();
    const join = this.createBlock();

    if (operator === '&&') {
      this.terminate({ op: 'JMP_IF_FALSE', condSlot: left, thenBlock: takeRight.id, elseBlock: takeLeft.id });
    } else if (operator === '||') {
      this.terminate({ op: 'JMP_IF_FALSE', condSlot: left, thenBlock: takeLeft.id, elseBlock: takeRight.id });
    } else {
      const nullish = this.alloc();
      this.emit({
        op: 'EQ',
        dst: nullish,
        a: left,
        b: this.constantSlot({ kind: 'null' }),
      });
      this.terminate({ op: 'JMP_IF_FALSE', condSlot: nullish, thenBlock: takeRight.id, elseBlock: takeLeft.id });
    }

    this.current = takeLeft;
    this.reachable = true;
    this.emit({ op: 'MOV', dst: result, src: left });
    this.terminate({ op: 'JMP', targetBlock: join.id });

    this.current = takeRight;
    this.reachable = true;
    const right = this.lowerExpression(asNode(node.right)!);
    this.emit({ op: 'MOV', dst: result, src: right });
    this.terminate({ op: 'JMP', targetBlock: join.id });

    this.current = join;
    this.reachable = true;
    return result;
  }

  private lowerConditional(node: AstNode): number {
    const test = this.lowerExpression(asNode(node.test)!);
    const result = this.alloc();
    const consequentBlock = this.createBlock();
    const alternateBlock = this.createBlock();
    const join = this.createBlock();

    this.terminate({ op: 'JMP_IF_FALSE', condSlot: test, thenBlock: consequentBlock.id, elseBlock: alternateBlock.id });

    this.current = consequentBlock;
    this.reachable = true;
    const consequent = this.lowerExpression(asNode(node.consequent)!);
    this.emit({ op: 'MOV', dst: result, src: consequent });
    this.terminate({ op: 'JMP', targetBlock: join.id });

    this.current = alternateBlock;
    this.reachable = true;
    const alternate = this.lowerExpression(asNode(node.alternate)!);
    this.emit({ op: 'MOV', dst: result, src: alternate });
    this.terminate({ op: 'JMP', targetBlock: join.id });

    this.current = join;
    this.reachable = true;
    return result;
  }

  private lowerUpdate(node: AstNode): number {
    const argument = asNode(node.argument);
    if (argument === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing update target');
    }
    if (argument.type === 'MemberExpression') return this.lowerMemberUpdate(node, argument);
    if (argument.type !== 'Identifier') {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'update target must be an identifier or member');
    }
    const reference = this.references.get(startOf(argument));
    if (reference === undefined || reference.bindingId === null) {
      throw new UnsupportedSyntaxError('Identifier', startOf(argument), 'update of an unresolved identifier');
    }
    const binding = this.bindings.get(reference.bindingId);
    if (binding === undefined) throw new Error(`unknown binding ${String(reference.bindingId)}`);
    this.rejectImmutableWrite(argument, binding);
    const increment = node.operator === '++';
    const work = this.alloc();
    const cell = this.cellSlots.get(binding.id);
    if (cell !== undefined) {
      this.emit({ op: 'CELL_GET', dst: work, cellSlot: cell });
    } else {
      this.emit({ op: 'MOV', dst: work, src: this.slotFor(binding) });
    }
    const dst = this.alloc();
    this.emit(
      node.prefix === true
        ? { op: increment ? 'INC' : 'DEC', target: work }
        : { op: increment ? 'POST_INC' : 'POST_DEC', dst, target: work },
    );
    this.writeBinding(binding, work);
    if (node.prefix === true) {
      this.emit({ op: 'MOV', dst, src: work });
    }
    return dst;
  }

  private lowerMemberUpdate(node: AstNode, member: AstNode): number {
    const object = this.lowerExpression(asNode(member.object)!);
    const key = this.memberKey(member);
    const current = this.alloc();
    this.emit({ op: 'GET_PROP', dst: current, obj: object, key });
    const increment = node.operator === '++';
    const dst = this.alloc();
    this.emit(
      node.prefix === true
        ? { op: increment ? 'INC' : 'DEC', target: current }
        : { op: increment ? 'POST_INC' : 'POST_DEC', dst, target: current },
    );
    this.emit({ op: 'SET_PROP', obj: object, key, val: current });
    if (node.prefix === true) {
      this.emit({ op: 'MOV', dst, src: current });
    }
    return dst;
  }

  private lowerMemberAssignment(node: AstNode, member: AstNode): number {
    const operator = String(node.operator);
    const object = this.lowerExpression(asNode(member.object)!);
    const key = this.memberKey(member);
    if (operator === '=') {
      const value = this.lowerExpression(asNode(node.right)!);
      this.emit({ op: 'SET_PROP', obj: object, key, val: value });
      return value;
    }
    const opcode = BINARY_OP[operator.slice(0, -1)];
    if (opcode === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), `assignment operator ${operator}`);
    }
    const current = this.alloc();
    this.emit({ op: 'GET_PROP', dst: current, obj: object, key });
    const right = this.lowerExpression(asNode(node.right)!);
    const value = this.alloc();
    this.emit({ op: opcode, dst: value, a: current, b: right } as IrOp);
    this.emit({ op: 'SET_PROP', obj: object, key, val: value });
    return value;
  }

  private lowerAssignment(node: AstNode): number {
    const operator = String(node.operator);
    const left = asNode(node.left);
    if (left !== undefined && left.type === 'MemberExpression') {
      return this.lowerMemberAssignment(node, left);
    }
    if (left !== undefined && (left.type === 'ObjectPattern' || left.type === 'ArrayPattern')) {
      if (operator !== '=') {
        throw new UnsupportedSyntaxError(node.type, startOf(node), `assignment operator ${operator}`);
      }
      const value = this.lowerExpression(asNode(node.right)!);
      this.lowerAssignmentPattern(left, value);
      return value;
    }
    if (left === undefined || left.type !== 'Identifier') {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'assignment target must be an identifier or member');
    }
    const reference = this.references.get(startOf(left));
    if (reference === undefined) {
      throw new UnsupportedSyntaxError('Identifier', startOf(left), 'no reference recorded');
    }
    const binding = reference.bindingId === null ? undefined : this.bindings.get(reference.bindingId);
    this.rejectImmutableWrite(node, binding);

    if (operator === '=') {
      const value = this.lowerExpression(asNode(node.right)!);
      this.storeReference(left, binding, value);
      return value;
    }

    const opcode = BINARY_OP[operator.slice(0, -1)];
    if (opcode === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), `assignment operator ${operator}`);
    }
    const current = this.lowerIdentifier(left);
    const right = this.lowerExpression(asNode(node.right)!);
    const value = this.alloc();
    this.emit({ op: opcode, dst: value, a: current, b: right } as IrOp);
    this.storeReference(left, binding, value);
    return value;
  }

  private storeReference(node: AstNode, binding: BindingInfo | undefined, value: number): void {
    if (binding === undefined) {
      this.emit({
        op: 'STORE_GLOBAL',
        nameConstIdx: this.module.addConstant({ kind: 'string', value: String(node.name) }),
        src: value,
      });
      return;
    }
    this.writeBinding(binding, value);
  }

  private lowerAwait(node: AstNode): number {
    if (!this.isAsync) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'await outside an async function');
    }
    const argument = asNode(node.argument);
    if (argument === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing awaited value');
    }
    return this.awaitSlot(this.lowerExpression(argument));
  }

  /** Suspends on `value` and resumes in a fresh block with the settled result. */
  private awaitSlot(value: number): number {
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
  private awaitIfSync(value: number, syncFallback: number): number {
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

  /**
   * Concatenates cooked quasis with the substitutions. Substitutions use
   * `ADD_ANY`, so an object with a `Symbol.toPrimitive` sees the `default` hint
   * instead of the spec's `string` hint; primitive values match exactly.
   */
  private lowerTemplate(node: AstNode): number {
    const quasis = asNodes(node.quasis);
    const expressions = asNodes(node.expressions);
    const cooked = (index: number): string => {
      const value = quasis[index]?.value as { cooked?: unknown } | undefined;
      if (typeof value?.cooked !== 'string') {
        throw new UnsupportedSyntaxError(node.type, startOf(node), 'invalid template quasi');
      }
      return value.cooked;
    };

    let result = this.constantSlot({ kind: 'string', value: cooked(0) });
    for (let index = 0; index < expressions.length; index++) {
      const substituted = this.lowerExpression(expressions[index]!);
      const joined = this.alloc();
      this.emit({ op: 'ADD_ANY', dst: joined, a: result, b: substituted });
      const tail = this.constantSlot({ kind: 'string', value: cooked(index + 1) });
      const next = this.alloc();
      this.emit({ op: 'ADD_ANY', dst: next, a: joined, b: tail });
      result = next;
    }
    return result;
  }

  private lowerNew(node: AstNode): number {
    const callee = asNode(node.callee);
    if (callee === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing constructor');
    }
    const args = asNodes(node.arguments);
    const hasSpread = args.some((argument) => argument.type === 'SpreadElement');
    const ctor = this.lowerExpression(callee);
    if (hasSpread) {
      const argList = this.lowerArgumentList(args);
      const dst = this.alloc();
      this.emit({ op: 'NEW_ARGS', dst, ctor, args: argList });
      return dst;
    }
    const values = args.map((argument) => this.lowerExpression(argument));
    const argStart = this.contiguous(values);
    const dst = this.alloc();
    this.emit({ op: 'NEW', dst, ctor, argCount: values.length, argStartSlot: argStart });
    return dst;
  }

  private lowerClass(node: AstNode, isDeclaration: boolean): number {
    const superClass = asNode(node.superClass);
    const body = asNode(node.body);
    if (body === undefined || body.type !== 'ClassBody') {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing class body');
    }
    const members = asNodes(body.body);
    const id = asNode(node.id);
    const className = id === undefined ? '' : String(id.name);
    const outerScope = this.currentScopeId;

    // Validate the whole member list before emitting anything, so an
    // unsupported member never leaves a half-built class in the IR.
    let constructorMember: AstNode | undefined;
    for (const member of members) {
      if (member.type === 'PropertyDefinition') {
        throw new UnsupportedSyntaxError(member.type, startOf(member), 'class field');
      }
      if (member.type === 'StaticBlock') {
        throw new UnsupportedSyntaxError(member.type, startOf(member), 'static block');
      }
      if (member.type !== 'MethodDefinition') {
        throw new UnsupportedSyntaxError(member.type, startOf(member), 'unsupported class member');
      }
      const kind = String(member.kind);
      if (kind === 'get' || kind === 'set') {
        throw new UnsupportedSyntaxError(member.type, startOf(member), `${kind}ter method`);
      }
      const key = asNode(member.key);
      if (key !== undefined && key.type === 'PrivateIdentifier') {
        throw new UnsupportedSyntaxError(key.type, startOf(key), 'private class member');
      }
      if (kind === 'constructor') {
        if (constructorMember !== undefined) {
          throw new UnsupportedSyntaxError(member.type, startOf(member), 'duplicate constructor');
        }
        constructorMember = member;
      }
    }

    const classScope = this.scopes.scopes.find(
      (entry) => entry.kind === 'class' && entry.start === startOf(node),
    )?.id;
    if (classScope === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing class scope');
    }

    const previousScope = this.currentScopeId;
    this.currentScopeId = classScope;
    // The class scope declares only the inner name binding; it stays in TDZ
    // until the class body has been evaluated.
    this.initializeScope(classScope);

    // Heritage evaluates with the inner name still in TDZ, so `class C extends C`
    // throws like native code. Only VM classes are accepted at runtime.
    let parentSlot: number;
    if (superClass === undefined) {
      parentSlot = this.constantSlot({ kind: 'null' });
    } else {
      if (superClass.type === 'Literal' && superClass.value === null) {
        throw new UnsupportedSyntaxError(superClass.type, startOf(superClass), 'null superclass');
      }
      parentSlot = this.lowerExpression(superClass);
    }

    // The constructor closure is built first because MAKE_CLASS needs it. No
    // observable code runs in between, since the class value is what computed
    // keys and method closures may observe.
    let ctorSlot: number;
    if (constructorMember === undefined) {
      ctorSlot = this.constantSlot({ kind: 'null' });
    } else {
      const ctorFnId = this.memberFunctionId(constructorMember);
      ctorSlot = this.alloc();
      this.functionValue(ctorFnId, ctorSlot);
    }

    const classSlot = this.alloc();
    this.emit({
      op: 'MAKE_CLASS',
      dst: classSlot,
      ctor: ctorSlot,
      parent: parentSlot,
      nameConstIdx: this.module.addConstant({ kind: 'string', value: className }),
    });

    const prototypeSlot = this.alloc();
    this.emit({
      op: 'GET_PROP',
      dst: prototypeSlot,
      obj: classSlot,
      key: this.constantSlot({ kind: 'string', value: 'prototype' }),
    });
    // A constructor's home is the prototype, so `super.x` in it resolves like
    // it does for instance methods.
    if (constructorMember !== undefined) {
      this.emit({ op: 'SET_HOME', closure: ctorSlot, home: prototypeSlot });
    }
    // Method definitions evaluate in source order, including their computed keys.
    for (const member of members) {
      if (member === constructorMember) continue;
      const keyNode = asNode(member.key);
      let key: number;
      if (member.computed === true) {
        if (keyNode === undefined) {
          throw new UnsupportedSyntaxError(member.type, startOf(member), 'missing computed key');
        }
        key = this.lowerExpression(keyNode);
      } else {
        key = this.propertyKey(keyNode);
      }
      const fnId = this.memberFunctionId(member);
      const methodSlot = this.alloc();
      this.functionValue(fnId, methodSlot);
      const homeSlot = member.static === true ? classSlot : prototypeSlot;
      this.emit({ op: 'SET_HOME', closure: methodSlot, home: homeSlot });
      this.emit({ op: 'SET_PROP', obj: homeSlot, key, val: methodSlot });
    }

    // The class name binding stays in TDZ while elements are evaluated, so a
    // computed key that reads it throws like native code.
    const inner = this.scopes.bindings.find(
      (binding) => binding.scopeId === classScope && binding.kind === 'class' && binding.name === className,
    );
    if (inner !== undefined) this.writeBinding(inner, classSlot);

    this.currentScopeId = previousScope;

    if (isDeclaration && id !== undefined) {
      const binding = this.bindingByName(outerScope, className);
      if (binding === undefined) {
        throw new UnsupportedSyntaxError(node.type, startOf(node), `no binding for ${className}`);
      }
      this.writeBinding(binding, classSlot);
    }
    return classSlot;
  }

  /** Resolves the function id of a constructor or method's `value`. */
  private memberFunctionId(member: AstNode): number {
    const value = asNode(member.value);
    if (value === undefined || value.type !== 'FunctionExpression') {
      throw new UnsupportedSyntaxError(
        member.type,
        startOf(member),
        'class method must be a plain function',
      );
    }
    const fnId = this.module.functionIdByStart.get(startOf(value));
    if (fnId === undefined) {
      throw new UnsupportedSyntaxError(value.type, startOf(value), 'missing method function id');
    }
    return fnId;
  }

  private lowerCall(node: AstNode): number {
    if (node.optional === true) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'optional call');
    }
    const callee = asNode(node.callee);
    if (callee === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing callee');
    }
    const args = asNodes(node.arguments);
    const hasSpread = args.some((argument) => argument.type === 'SpreadElement');

    // `super(...)` reuses the instance created by `new`; SET_THIS keeps later
    // reads of `this` pointing at whatever the parent constructor returned.
    if (callee.type === 'Super') {
      if (hasSpread) {
        const argList = this.lowerArgumentList(args);
        const dst = this.alloc();
        this.emit({ op: 'SUPER_CALL_ARGS', dst, args: argList });
        this.emit({ op: 'SET_THIS', src: dst });
        return dst;
      }
      const values = args.map((argument) => this.lowerExpression(argument));
      const argStart = this.contiguous(values);
      const dst = this.alloc();
      this.emit({ op: 'SUPER_CALL', dst, argCount: values.length, argStartSlot: argStart });
      this.emit({ op: 'SET_THIS', src: dst });
      return dst;
    }

    // Method call: the receiver must be bound to the callee.
    if (callee.type === 'MemberExpression') {
      if (callee.optional === true) {
        throw new UnsupportedSyntaxError(node.type, startOf(node), 'optional chaining');
      }
      const receiverNode = asNode(callee.object);
      if (receiverNode !== undefined && receiverNode.type === 'Super') {
        const key = this.memberKey(callee);
        if (hasSpread) {
          // Look the method up first so a super getter runs before the arguments.
          const method = this.alloc();
          this.emit({ op: 'GET_SUPER', dst: method, key });
          const thisArg = this.alloc();
          this.emit({ op: 'GET_THIS', dst: thisArg });
          const argList = this.lowerArgumentList(args);
          const dst = this.alloc();
          this.emit({ op: 'CALL_ARGS', dst, callee: method, thisVal: thisArg, args: argList });
          return dst;
        }
        const values = args.map((argument) => this.lowerExpression(argument));
        const argStart = this.contiguous(values);
        const dst = this.alloc();
        this.emit({
          op: 'CALL_SUPER',
          dst,
          key,
          argCount: values.length,
          argStartSlot: argStart,
        });
        return dst;
      }
      const receiver = this.lowerExpression(receiverNode!);
      const key = this.memberKey(callee);
      if (hasSpread) {
        const method = this.alloc();
        this.emit({ op: 'GET_PROP', dst: method, obj: receiver, key });
        const argList = this.lowerArgumentList(args);
        const dst = this.alloc();
        this.emit({ op: 'CALL_ARGS', dst, callee: method, thisVal: receiver, args: argList });
        return dst;
      }
      const values = args.map((argument) => this.lowerExpression(argument));
      const argStart = this.contiguous(values);
      const dst = this.alloc();
      this.emit({
        op: 'CALL_METHOD',
        dst,
        obj: receiver,
        key,
        argCount: values.length,
        argStartSlot: argStart,
      });
      return dst;
    }

    if (!hasSpread && callee.type === 'Identifier') {
      // Fast path: a top-level function declaration that is never reassigned.
      const reference = this.references.get(startOf(callee));
      const binding = reference?.bindingId == null ? undefined : this.bindings.get(reference.bindingId);
      const directId =
        binding !== undefined &&
        binding.kind === 'function' &&
        !this.module.reassignedBindings.has(binding.id)
          ? this.module.functionIdByBinding.get(binding.id)
          : undefined;

      if (directId !== undefined && (this.module.capturedByFunction.get(directId)?.length ?? 0) === 0) {
        const values = args.map((argument) => this.lowerExpression(argument));
        const argStart = this.contiguous(values);
        const dst = this.alloc();
        this.emit({ op: 'CALL_DIRECT', dst, fnId: directId, argCount: values.length, argStartSlot: argStart });
        return dst;
      }
    }

    const calleeValue = this.lowerExpression(callee);
    if (hasSpread) {
      const argList = this.lowerArgumentList(args);
      const dst = this.alloc();
      this.emit({
        op: 'CALL_ARGS',
        dst,
        callee: calleeValue,
        thisVal: this.undefinedSlot(),
        args: argList,
      });
      return dst;
    }
    const values = args.map((argument) => this.lowerExpression(argument));
    const argStart = this.contiguous(values);
    const dst = this.alloc();
    this.emit({ op: 'CALL', dst, callee: calleeValue, argCount: values.length, argStartSlot: argStart });
    return dst;
  }

  /** Materializes a call's arguments as an array in source order. */
  private lowerArgumentList(args: readonly AstNode[]): number {
    const list = this.alloc();
    this.emit({ op: 'ARR_NEW', dst: list, count: 0, startSlot: this.contiguous([]) });
    for (const argument of args) {
      if (argument.type === 'SpreadElement') {
        const source = this.lowerExpression(asNode(argument.argument)!);
        this.appendIterable(list, source);
        continue;
      }
      const value = this.lowerExpression(argument);
      this.emit({ op: 'ARR_PUSH', array: list, src: value });
    }
    return list;
  }

  /**
   * Appends every value of `source` to `target` through the iterator protocol.
   *
   * Iterating here rather than in the runtime keeps the loop in IR form and
   * avoids a host round-trip per step. Like `for-of`, leaving early never calls
   * `iterator.return()`.
   */
  private appendIterable(target: number, source: number): void {
    const builtinSymbol = this.alloc();
    this.emit({
      op: 'LOAD_GLOBAL',
      dst: builtinSymbol,
      nameConstIdx: this.module.addConstant({ kind: 'string', value: 'Symbol' }),
    });
    const iteratorKey = this.alloc();
    this.emit({
      op: 'GET_PROP',
      dst: iteratorKey,
      obj: builtinSymbol,
      key: this.constantSlot({ kind: 'string', value: 'iterator' }),
    });
    const iterator = this.alloc();
    this.emit({
      op: 'CALL_METHOD',
      dst: iterator,
      obj: source,
      key: iteratorKey,
      argCount: 0,
      argStartSlot: this.contiguous([]),
    });
    const nextKey = this.constantSlot({ kind: 'string', value: 'next' });
    const doneKey = this.constantSlot({ kind: 'string', value: 'done' });
    const valueKey = this.constantSlot({ kind: 'string', value: 'value' });

    const testBlock = this.createBlock();
    const bodyBlock = this.createBlock();
    const exitBlock = this.createBlock();
    this.terminate({ op: 'JMP', targetBlock: testBlock.id });

    this.current = testBlock;
    this.reachable = true;
    const step = this.alloc();
    this.emit({
      op: 'CALL_METHOD',
      dst: step,
      obj: iterator,
      key: nextKey,
      argCount: 0,
      argStartSlot: this.contiguous([]),
    });
    const done = this.alloc();
    this.emit({ op: 'GET_PROP', dst: done, obj: step, key: doneKey });
    this.terminate({
      op: 'JMP_IF_FALSE',
      condSlot: done,
      thenBlock: exitBlock.id,
      elseBlock: bodyBlock.id,
    });

    this.current = bodyBlock;
    this.reachable = true;
    const value = this.alloc();
    this.emit({ op: 'GET_PROP', dst: value, obj: step, key: valueKey });
    this.emit({ op: 'ARR_PUSH', array: target, src: value });
    this.terminate({ op: 'JMP', targetBlock: testBlock.id });

    this.current = exitBlock;
    this.reachable = true;
  }
}

/**
 * True when the module body itself awaits, which makes the entry function
 * async. Function bodies own their awaits and are skipped.
 */
function containsTopLevelAwait(node: AstNode): boolean {
  switch (node.type) {
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      return false;
    case 'AwaitExpression':
      return true;
    case 'ForOfStatement':
      if (node.await === true) return true;
      break;
    default:
      break;
  }
  for (const value of Object.values(node)) {
    const child = asNode(value);
    if (child !== undefined) {
      if (containsTopLevelAwait(child)) return true;
      continue;
    }
    for (const entry of asNodes(value)) {
      if (containsTopLevelAwait(entry)) return true;
    }
  }
  return false;
}

function collectFunctions(node: AstNode, out: AstNode[]): void {
  if (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  ) {
    out.push(node);
  }
  for (const value of Object.values(node)) {
    const child = asNode(value);
    if (child !== undefined) {
      collectFunctions(child, out);
      continue;
    }
    for (const entry of asNodes(value)) collectFunctions(entry, out);
  }
}

/** Records the `value` nodes of class methods; only those have a class home. */
function collectClassMethodValues(node: AstNode, out: Set<number>): void {
  if (node.type === 'ClassBody') {
    for (const member of asNodes(node.body)) {
      if (member.type !== 'MethodDefinition') continue;
      const value = asNode(member.value);
      if (value !== undefined) out.add(startOf(value));
    }
  }
  for (const value of Object.values(node)) {
    const child = asNode(value);
    if (child !== undefined) {
      collectClassMethodValues(child, out);
      continue;
    }
    for (const entry of asNodes(value)) collectClassMethodValues(entry, out);
  }
}

function sameConstant(left: ConstantValue, right: ConstantValue): boolean {  if (left.kind !== right.kind) return false;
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
  const references = new Map<number, ReferenceInfo>();
  for (const reference of scopes.references) references.set(reference.start, reference);
  const bindings = new Map<number, BindingInfo>();
  for (const binding of scopes.bindings) bindings.set(binding.id, binding);

  const module = new ModuleBuilder();
  const statements = asNodes(root.body);

  // Function ids first: calls and function values need the target id before
  // bodies are lowered. Declarations, expressions and arrows share the table.
  const functionNodes: AstNode[] = [];
  collectFunctions(root, functionNodes);
  const methodValueStarts = new Set<number>();
  collectClassMethodValues(root, methodValueStarts);
  const functions: { node: AstNode; fnId: number }[] = [];
  functionNodes.forEach((node, index) => {
    const fnId = index + 1;
    functions.push({ node, fnId });
    module.functionIdByStart.set(startOf(node), fnId);

    if (node.type !== 'FunctionDeclaration') return;

    const id = asNode(node.id);
    if (id === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'anonymous function declaration');
    }
    const innerScope = scopes.scopes.find(
      (entry) => entry.kind === 'function' && entry.start === startOf(node),
    );
    if (innerScope === undefined || innerScope.parentId === null) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing function scope');
    }
    const binding = scopes.bindings.find(
      (entry) =>
        entry.scopeId === innerScope.parentId &&
        entry.name === String(id.name) &&
        entry.kind === 'function',
    );
    if (binding === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing function binding');
    }
    module.functionIdByBinding.set(binding.id, fnId);
    const assigned = scopes.references.some(
      (reference) => reference.bindingId === binding.id && reference.isWrite,
    );
    if (assigned) module.reassignedBindings.add(binding.id);
  });

  // Map scope-graph function ids to lowering function ids, then propagate captures
  // down the function chain so every intermediate frame carries the cell.
  const lowerIdByScopeFn = new Map<number, number>();
  for (const entry of functions) {
    const innerScope = scopes.scopes.find(
      (scope) => scope.kind === 'function' && scope.start === startOf(entry.node),
    );
    const info = scopes.functions.find((scopeFn) => scopeFn.scopeId === innerScope?.id);
    if (innerScope !== undefined && info !== undefined) {
      lowerIdByScopeFn.set(info.id, entry.fnId);
    }
  }
  const parentLower = new Map<number, number>([[0, -1]]);
  for (const [scopeFnId, lowerId] of lowerIdByScopeFn) {
    const info = scopes.functions.find((entry) => entry.id === scopeFnId);
    const parentFn = info?.parentFunctionId ?? null;
    parentLower.set(lowerId, parentFn === null ? 0 : (lowerIdByScopeFn.get(parentFn) ?? 0));
  }
  const addCaptured = (fnId: number, bindingId: number): void => {
    const list = module.capturedByFunction.get(fnId) ?? [];
    if (!list.includes(bindingId)) list.push(bindingId);
    module.capturedByFunction.set(fnId, list);
  };
  for (const reference of scopes.references) {
    if (reference.bindingId === null) continue;
    const binding = bindings.get(reference.bindingId);
    if (binding === undefined) continue;
    const declFnScope = scopes.scopes[binding.scopeId]?.functionId ?? null;
    const declLower = declFnScope === null ? 0 : (lowerIdByScopeFn.get(declFnScope) ?? 0);
    const refLower = reference.functionId === null ? 0 : (lowerIdByScopeFn.get(reference.functionId) ?? 0);
    let current = refLower;
    while (current !== declLower && current !== -1) {
      addCaptured(current, binding.id);
      current = parentLower.get(current) ?? -1;
    }
  }
  for (const list of module.capturedByFunction.values()) list.sort((left, right) => left - right);
  for (const list of module.capturedByFunction.values()) {
    for (const bindingId of list) {
      const binding = bindings.get(bindingId);
      if (binding === undefined) continue;
      const declFnScope = scopes.scopes[binding.scopeId]?.functionId ?? null;
      const declLower = declFnScope === null ? 0 : (lowerIdByScopeFn.get(declFnScope) ?? 0);
      const set = module.cellBindings.get(declLower) ?? new Set<number>();
      set.add(bindingId);
      module.cellBindings.set(declLower, set);
    }
  }

  const functionNodeByLowerId = new Map<number, AstNode>();
  for (const entry of functions) functionNodeByLowerId.set(entry.fnId, entry.node);
  const superAllowed = new Map<number, boolean>();
  // `super` resolves against a class method's home object. Object-literal
  // methods have their own home and are not modeled, so reject them instead of
  // silently using the enclosing class's home.
  const canUseSuper = (fnId: number): boolean => {
    const cached = superAllowed.get(fnId);
    if (cached !== undefined) return cached;
    const node = functionNodeByLowerId.get(fnId);
    let allowed = false;
    if (node !== undefined) {
      if (methodValueStarts.has(startOf(node))) {
        allowed = true;
      } else if (node.type === 'ArrowFunctionExpression') {
        const parent = parentLower.get(fnId) ?? 0;
        allowed = parent !== 0 && canUseSuper(parent);
      }
    }
    superAllowed.set(fnId, allowed);
    return allowed;
  };

  // Entry function keeps id 0.
  module.functions.push(
    new FunctionBuilder(
      module,
      scopes,
      references,
      bindings,
      0,
      0,
      module.capturedByFunction.get(0) ?? [],
    ).build('<module>', true, 0, 0, statements, containsTopLevelAwait(root)),
  );

  for (const entry of functions) {
    const functionScope = scopes.scopes.find(
      (scope) => scope.kind === 'function' && scope.start === startOf(entry.node),
    );
    if (functionScope === undefined) {
      throw new UnsupportedSyntaxError(entry.node.type, startOf(entry.node), 'missing function scope');
    }
    const info = scopes.functions.find((scopeFn) => scopeFn.scopeId === functionScope.id);
    if (info === undefined) {
      throw new UnsupportedSyntaxError(entry.node.type, startOf(entry.node), 'missing function info');
    }
    if (info.usesSuper && !canUseSuper(entry.fnId)) {
      throw new UnsupportedSyntaxError(
        entry.node.type,
        startOf(entry.node),
        'super outside a class method',
      );
    }
    const body = asNode(entry.node.body);
    const isBlock = body?.type === 'BlockStatement';
    const bodyStatements = isBlock ? asNodes(body.body) : [];
    const bodyExpression = body !== undefined && !isBlock ? body : undefined;
    const isArrow = entry.node.type === 'ArrowFunctionExpression';
    module.functions.push(
      new FunctionBuilder(
        module,
        scopes,
        references,
        bindings,
        functionScope.id,
        entry.fnId,
        module.capturedByFunction.get(entry.fnId) ?? [],
      ).build(
        String(asNode(entry.node.id)?.name ?? (isArrow ? '<arrow>' : 'anonymous')),
        info.strict,
        info.totalParams,
        info.paramCount,
        bodyStatements,
        info.isAsync,
        isArrow,
        bodyExpression,
        asNodes(entry.node.params),
        info.usesArguments,
        info.isMappedArguments,
      ),
    );
  }

  return {
    module: {
      sourceType: 'module',
      strict: true,
      constants: module.constants,
      functions: module.functions,
    },
    scopes,
  };
}
