import { Op } from '../isa/spec.js';

export interface AssembledCode {
  code: Uint16Array;
  consts: unknown[];
  slotCount: number;
  paramCount: number;
  capturedSlots: number[];
}

export type BinaryOp =
  | 'ADD_I32'
  | 'SUB_I32'
  | 'MUL_I32'
  | 'IMUL32'
  | 'BIT_AND'
  | 'BIT_OR'
  | 'BIT_XOR'
  | 'SHL'
  | 'SHR'
  | 'USHR'
  | 'LT'
  | 'LTE'
  | 'GT'
  | 'GTE'
  | 'SEQ'
  | 'ADD_ANY'
  | 'SUB_ANY'
  | 'MUL_ANY'
  | 'DIV_ANY'
  | 'MOD_ANY'
  | 'POW_ANY'
  | 'EQ'
  | 'NEQ'
  | 'SNEQ';

export type UnaryOp = 'NEG' | 'POS' | 'NOT' | 'BIT_NOT' | 'TYPEOF';

const MAX_WORDS = 0xffff;
const MAX_WORD = 0xffff;
/**
 * Emits the fixed-width word encoding consumed by `runVm`.
 * Labels resolve at `finish()`; every label must be placed exactly once.
 */
export class Assembler {
  private readonly words: number[] = [];
  private readonly consts: unknown[] = [];
  private readonly labels = new Map<number, number>();
  private readonly fixups: { at: number; label: number }[] = [];
  private readonly meshFixups: { at: number; node: number; label: number }[] = [];
  private meshResolved = false;
  private nextLabelId = 0;

  constructor(
    private readonly slotCount: number,
    private readonly paramCount = 0,
    private readonly capturedSlots: readonly number[] = [],
  ) {}

  label(): number {
    return this.nextLabelId++;
  }

  place(labelId: number): this {
    if (this.labels.has(labelId)) {
      throw new Error(`Label ${String(labelId)} placed twice`);
    }
    this.labels.set(labelId, this.words.length);
    return this;
  }

  loadConst(dst: number, value: unknown): this {
    return this.emit(Op.CONST, dst, this.constantIndex(value));
  }

  newRegExp(dst: number, pattern: string, flags: string): this {
    return this.emit(Op.NEW_REGEXP, dst, this.constantIndex(pattern), this.constantIndex(flags));
  }

  move(dst: number, src: number): this {
    return this.emit(Op.MOV, dst, src);
  }

  /** Emits an ephemeral fused handler: `[id, ...operandWords]` (`M3.3a`). */
  dynamicSuperop(id: number, operands: readonly number[]): this {
    this.words.push(id, ...operands);
    return this;
  }

  bin(op: BinaryOp, dst: number, a: number, b: number): this {
    return this.emit(Op[op], dst, a, b);
  }

  unary(op: UnaryOp, dst: number, src: number): this {
    return this.emit(Op[op], dst, src);
  }

  loadGlobal(dst: number, name: string): this {
    return this.emit(Op.LOAD_GLOBAL, dst, this.constantIndex(name));
  }

  storeGlobal(name: string, src: number, strict: boolean): this {
    return this.emit(Op.STORE_GLOBAL, this.constantIndex(name), src, strict ? 1 : 0);
  }

  typeofGlobal(dst: number, name: string): this {
    return this.emit(Op.TYPEOF_GLOBAL, dst, this.constantIndex(name));
  }

  loadUninit(dst: number): this {
    return this.emit(Op.LOAD_UNINIT, dst);
  }

  checkTdz(src: number): this {
    return this.emit(Op.CHECK_TDZ, src);
  }

  inc(target: number): this {
    return this.emit(Op.INC, target);
  }

  dec(target: number): this {
    return this.emit(Op.DEC, target);
  }

  postInc(dst: number, src: number): this {
    return this.emit(Op.POST_INC, dst, src);
  }

  postDec(dst: number, src: number): this {
    return this.emit(Op.POST_DEC, dst, src);
  }

  throwValue(src: number): this {
    return this.emit(Op.THROW, src);
  }

  objNew(dst: number): this {
    return this.emit(Op.OBJ_NEW, dst);
  }

  arrNew(dst: number, count: number, startSlot: number): this {
    return this.emit(Op.ARR_NEW, dst, count, startSlot);
  }

  arrPush(array: number, src: number): this {
    return this.emit(Op.ARR_PUSH, array, src);
  }

  objSpread(obj: number, src: number): this {
    return this.emit(Op.OBJ_SPREAD, obj, src);
  }

  getProp(dst: number, obj: number, key: number): this {
    return this.emit(Op.GET_PROP, dst, obj, key);
  }

  setProp(obj: number, key: number, value: number, strict: boolean): this {
    return this.emit(Op.SET_PROP, obj, key, value, strict ? 1 : 0);
  }

  delProp(dst: number, obj: number, key: number, strict: boolean): this {
    return this.emit(Op.DEL_PROP, dst, obj, key, strict ? 1 : 0);
  }

  hasProp(dst: number, key: number, obj: number): this {
    return this.emit(Op.IN, dst, key, obj);
  }

  len(dst: number, obj: number): this {
    return this.emit(Op.LEN, dst, obj);
  }

  loadIdx(dst: number, obj: number, idx: number): this {
    return this.emit(Op.LOAD_IDX, dst, obj, idx);
  }

  callDirect(dst: number, fnId: number, argCount: number, argStart: number): this {
    return this.emit(Op.CALL_DIRECT, dst, fnId, argCount, argStart);
  }

  call(dst: number, callee: number, argCount: number, argStart: number): this {
    return this.emit(Op.CALL, dst, callee, argCount, argStart);
  }

  callArgs(dst: number, callee: number, thisVal: number, args: number): this {
    return this.emit(Op.CALL_ARGS, dst, callee, thisVal, args);
  }

  callMethod(
    dst: number,
    obj: number,
    key: number,
    argCount: number,
    argStart: number,
  ): this {
    return this.emit(Op.CALL_METHOD, dst, obj, key, argCount, argStart);
  }

  getThis(dst: number): this {
    return this.emit(Op.GET_THIS, dst);
  }

  makeFunction(dst: number, fnId: number): this {
    return this.emit(Op.MAKE_FUNCTION, dst, fnId);
  }

  makeClass(dst: number, ctor: number, parent: number, name: string): this {
    return this.emit(Op.MAKE_CLASS, dst, ctor, parent, this.constantIndex(name));
  }

  getSuper(dst: number, key: number): this {
    return this.emit(Op.GET_SUPER, dst, key);
  }

  callSuper(dst: number, key: number, argCount: number, argStart: number): this {
    return this.emit(Op.CALL_SUPER, dst, key, argCount, argStart);
  }

  superCall(dst: number, argCount: number, argStart: number): this {
    return this.emit(Op.SUPER_CALL, dst, argCount, argStart);
  }

  newArgs(dst: number, ctor: number, args: number): this {
    return this.emit(Op.NEW_ARGS, dst, ctor, args);
  }

  superCallArgs(dst: number, args: number): this {
    return this.emit(Op.SUPER_CALL_ARGS, dst, args);
  }

  setThis(src: number): this {
    return this.emit(Op.SET_THIS, src);
  }

  setHome(closure: number, home: number): this {
    return this.emit(Op.SET_HOME, closure, home);
  }

  restArgs(dst: number, start: number): this {
    return this.emit(Op.REST_ARGS, dst, start);
  }

  getArgs(dst: number): this {
    return this.emit(Op.GET_ARGS, dst);
  }

  requireObject(src: number): this {
    return this.emit(Op.REQUIRE_OBJECT, src);
  }

  arrayRest(dst: number, src: number, start: number): this {
    return this.emit(Op.ARRAY_REST, dst, src, start);
  }

  objectRest(dst: number, src: number, exclusions: number): this {
    return this.emit(Op.OBJECT_REST, dst, src, exclusions);
  }

  cellNew(dst: number, initSrc: number): this {
    return this.emit(Op.CELL_NEW, dst, initSrc);
  }

  cellGet(dst: number, cellSlot: number): this {
    return this.emit(Op.CELL_GET, dst, cellSlot);
  }

  cellSet(cellSlot: number, src: number): this {
    return this.emit(Op.CELL_SET, cellSlot, src);
  }

  makeClosure(dst: number, fnId: number, cellCount: number, cellStartSlot: number): this {
    return this.emit(Op.MAKE_CLOSURE, dst, fnId, cellCount, cellStartSlot);
  }

  construct(dst: number, ctor: number, argCount: number, argStart: number): this {
    return this.emit(Op.NEW, dst, ctor, argCount, argStart);
  }

  awaitAt(dst: number, promise: number, labelId: number): this {
    const at = this.words.length + 3;
    this.words.push(Op.AWAIT, dst, promise, 0);
    this.fixups.push({ at, label: labelId });
    return this;
  }

  ret(src: number): this {
    return this.emit(Op.RET, src);
  }

  jump(labelId: number): this {
    const at = this.words.length + 1;
    this.words.push(Op.JMP, 0);
    this.fixups.push({ at, label: labelId });
    return this;
  }

  /**
   * Emits a cross-node jump. `labelId` belongs to the assembler of `nodeIndex`,
   * so the target is resolved by `resolveMeshTargets` once every node's labels
   * have been placed.
   */
  meshJump(nodeIndex: number, labelId: number): this {
    checkWord(nodeIndex, 'mesh node');
    const at = this.words.length + 2;
    this.words.push(Op.MESH_JUMP, nodeIndex, 0);
    this.meshFixups.push({ at, node: nodeIndex, label: labelId });
    return this;
  }

  resolveMeshTargets(resolve: (node: number, label: number) => number | undefined): this {
    for (const fixup of this.meshFixups) {
      const target = resolve(fixup.node, fixup.label);
      if (target === undefined) {
        throw new Error(
          `Unresolved mesh label ${String(fixup.label)} in node ${String(fixup.node)}`,
        );
      }
      checkWord(target, 'mesh target');
      this.words[fixup.at] = target;
    }
    this.meshResolved = true;
    return this;
  }

  jumpIfFalse(cond: number, labelId: number): this {
    const at = this.words.length + 2;
    this.words.push(Op.JMP_IF_FALSE, cond, 0);
    this.fixups.push({ at, label: labelId });
    return this;
  }

  jlt(a: number, b: number, labelId: number): this {
    return this.emitFalseBranch(Op.JLT, a, b, labelId);
  }

  jgt(a: number, b: number, labelId: number): this {
    return this.emitFalseBranch(Op.JGT, a, b, labelId);
  }

  jseq(a: number, b: number, labelId: number): this {
    return this.emitFalseBranch(Op.JSEQ, a, b, labelId);
  }

  /** Branches when `(a & b) !== 0`. */
  jbitnz(a: number, b: number, labelId: number): this {
    return this.emitFalseBranch(Op.JBITNZ, a, b, labelId);
  }

  xorUshr(dst: number, shift: number): this {
    return this.emit(Op.XOR_USHR, dst, shift);
  }

  rotl(dst: number, shift: number): this {
    return this.emit(Op.ROTL, dst, shift);
  }

  addJmp(dst: number, src: number, labelId: number): this {
    return this.emitFalseBranch(Op.ADD_JMP, dst, src, labelId);
  }

  private emitFalseBranch(op: number, a: number, b: number, labelId: number): this {
    const at = this.words.length + 3;
    this.words.push(op, a, b, 0);
    this.fixups.push({ at, label: labelId });
    return this;
  }

  offsetOf(labelId: number): number | undefined {
    return this.labels.get(labelId);
  }

  finish(): AssembledCode {
    if (this.meshFixups.length > 0 && !this.meshResolved) {
      throw new Error('mesh jump targets were not resolved before finish()');
    }
    for (const fixup of this.fixups) {
      const target = this.labels.get(fixup.label);
      if (target === undefined) {
        throw new Error(`Unresolved label ${String(fixup.label)}`);
      }
      this.words[fixup.at] = target;
    }
    if (this.words.length > MAX_WORDS) {
      throw new RangeError(`Program exceeds ${String(MAX_WORDS)} words: ${String(this.words.length)}`);
    }
    return {
      code: Uint16Array.from(this.words),
      consts: this.consts,
      slotCount: this.slotCount,
      paramCount: this.paramCount,
      capturedSlots: [...this.capturedSlots],
    };
  }

  private emit(op: number, ...operands: number[]): this {
    checkWord(op, 'opcode');
    for (const operand of operands) checkWord(operand, 'operand');
    this.words.push(op, ...operands);
    return this;
  }

  /** Interns a constant-pool value; fused handlers reuse the same pool. */
  constantIndex(value: unknown): number {
    const existing = this.consts.findIndex((entry) => Object.is(entry, value));
    if (existing >= 0) return existing;
    if (this.consts.length > MAX_WORD) {
      throw new RangeError(`Constant pool exceeds ${String(MAX_WORD)} entries`);
    }
    this.consts.push(value);
    return this.consts.length - 1;
  }
}

/**
 * The encoding stores every operand in one 16-bit word, so anything outside that
 * range would be silently truncated by `Uint16Array`.
 */
function checkWord(value: number, role: string): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_WORD) {
    throw new RangeError(`${role} ${String(value)} does not fit in a 16-bit word`);
  }
}
