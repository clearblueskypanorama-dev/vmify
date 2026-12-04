import type { ConstantValue, FunctionIR, IrOp, IrTerminator, ModuleIR } from '../ir/types.js';
import type { DynamicSuperopSites } from '../isa/dynamic-superops.js';
import type { Assembler } from '../runtime/encode.js';
import { emitBlockWithSuperops } from './superops.js';

/**
 * Low-level block emission shared by the single-node and mesh backends.
 *
 * Keeping it out of `register.ts` lets the mesh pipeline import the emitters
 * without creating an import cycle back into the backend entry point.
 */

export class UnsupportedIrError extends Error {
  constructor(
    readonly kind: string,
    readonly fnId: number,
    readonly blockId: number | null,
  ) {
    super(`unsupported IR node "${kind}" in function ${String(fnId)}${blockId === null ? '' : ` block ${String(blockId)}`}`);
    this.name = 'UnsupportedIrError';
  }
}

export interface BlockEmission {
  readonly module: ModuleIR;
  readonly fn: FunctionIR;
  readonly assembler: Assembler;
  readonly labels: ReadonlyMap<number, number>;
  readonly reads: ReadonlyMap<number, number> | undefined;
  readonly enabledSuperops: ReadonlySet<string>;
  /** Fused handler sites for this function (`M3.3a`). */
  readonly dynamicSites?: DynamicSuperopSites;
  readonly labelFor: (targetId: number, blockId: number) => number;
  readonly emitTerminator: (terminator: IrTerminator, blockId: number) => void;
  /** Prefix for "missing label" errors; the mesh path names its nodes. */
  readonly errorPrefix?: string;
}

/**
 * Places labels and emits every block of `fn`, with superoperator fusion when
 * `reads` is present. Single-node and per-node emission differ only in how
 * cross-block targets and terminators resolve, so both share this loop.
 */
export function emitBlocks(emission: BlockEmission): void {
  const { module, fn, assembler, labels, reads, enabledSuperops, labelFor, emitTerminator } =
    emission;
  const prefix = emission.errorPrefix ?? '';  for (let index = 0; index < fn.blocks.length; index++) {
    const block = fn.blocks[index]!;
    const label = labels.get(block.id);
    if (label === undefined) {
      throw new Error(`${prefix}missing label for block ${String(block.id)}`);
    }
    assembler.place(label);
    const nextBlockId = index + 1 < fn.blocks.length ? fn.blocks[index + 1]!.id : null;
    const emitOne = (op: IrOp): void => emitOp(assembler, module, fn, block.id, op);
    if (reads !== undefined) {
      emitBlockWithSuperops(
        assembler,
        module,
        block,
        nextBlockId,
        reads,
        enabledSuperops,
        {
          emitOp: emitOne,
          emitTerminator: (terminator) => emitTerminator(terminator, block.id),
          labelFor: (targetId) => labelFor(targetId, block.id),
        },
        emission.dynamicSites?.get(block.id),
      );
    } else {
      for (const op of block.ops) emitOne(op);
      emitTerminator(block.terminator, block.id);
    }
  }
}

export function emitMeshTerminator(
  assembler: Assembler,
  fn: FunctionIR,
  blockId: number,
  terminator: IrTerminator,
  labels: Map<number, number>,
  labelsByNode: readonly Map<number, number>[],
  nodeIndex: number,
): void {
  if (terminator.op === 'MESH_JUMP') {
    const targetLabels = labelsByNode[terminator.targetNodeId];
    if (targetLabels === undefined) {
      throw new Error(
        `mesh: function ${String(fn.id)} block ${String(blockId)} targets node ${String(terminator.targetNodeId)} outside the mesh`,
      );
    }
    assembler.meshJump(
      terminator.targetNodeId,
      labelFor(targetLabels, terminator.targetBlock, fn, blockId),
    );
    return;
  }
  emitTerminator(assembler, fn, blockId, terminator, labels);
}

export function labelFor(
  labels: Map<number, number>,
  blockId: number,
  fn: FunctionIR,
  from: number,
): number {
  const label = labels.get(blockId);
  if (label === undefined) {
    throw new Error(
      `function ${String(fn.id)} block ${String(from)} branches to unknown block ${String(blockId)}`,
    );
  }
  return label;
}

export function emitTerminator(
  assembler: Assembler,
  fn: FunctionIR,
  blockId: number,
  terminator: IrTerminator,
  labels: Map<number, number>,
): void {
  switch (terminator.op) {
    case 'JMP':
      assembler.jump(labelFor(labels, terminator.targetBlock, fn, blockId));
      return;
    case 'JMP_IF_FALSE':
      assembler.jumpIfFalse(
        terminator.condSlot,
        labelFor(labels, terminator.elseBlock, fn, blockId),
      );
      assembler.jump(labelFor(labels, terminator.thenBlock, fn, blockId));
      return;
    case 'RET':
      assembler.ret(terminator.valSlot);
      return;
    case 'THROW':
      assembler.throwValue(terminator.errSlot);
      return;
    case 'AWAIT':
      assembler.awaitAt(
        terminator.dstSlot,
        terminator.promiseSlot,
        labelFor(labels, terminator.resumeBlock, fn, blockId),
      );
      return;
    default:
      throw new UnsupportedIrError(terminator.op, fn.id, blockId);
  }
}

function emitOp(
  assembler: Assembler,
  module: ModuleIR,
  fn: FunctionIR,
  blockId: number,
  op: IrOp,
): void {
  switch (op.op) {
    case 'CONST': {
      const constant = module.constants[op.constIdx];
      if (constant?.kind === 'regexp') {
        assembler.newRegExp(op.dst, constant.pattern, constant.flags);
        return;
      }
      assembler.loadConst(op.dst, constantToValue(constant));
      return;
    }
    case 'MOV':
      assembler.move(op.dst, op.src);
      return;
    case 'LOAD_UNINIT':
      assembler.loadUninit(op.dst);
      return;
    case 'CHECK_TDZ':
      assembler.checkTdz(op.src);
      return;
    case 'LOAD_GLOBAL':
      assembler.loadGlobal(op.dst, requireName(module, op.nameConstIdx, fn, blockId));
      return;
    case 'TYPEOF_GLOBAL':
      assembler.typeofGlobal(op.dst, requireName(module, op.nameConstIdx, fn, blockId));
      return;
    case 'STORE_GLOBAL':
      assembler.storeGlobal(requireName(module, op.nameConstIdx, fn, blockId), op.src, fn.strict);
      return;
    case 'ADD_I32':
    case 'SUB_I32':
    case 'MUL_I32':
    case 'ADD_ANY':
    case 'SUB_ANY':
    case 'MUL_ANY':
    case 'DIV_ANY':
    case 'MOD_ANY':
    case 'POW_ANY':
    case 'BIT_AND':
    case 'BIT_OR':
    case 'BIT_XOR':
    case 'SHL':
    case 'SHR':
    case 'USHR':
    case 'EQ':
    case 'NEQ':
    case 'SEQ':
    case 'SNEQ':
    case 'LT':
    case 'LTE':
    case 'GT':
    case 'GTE':
      assembler.bin(op.op, op.dst, op.a, op.b);
      return;
    case 'NEG':
    case 'POS':
    case 'NOT':
    case 'BIT_NOT':
    case 'TYPEOF':
      assembler.unary(op.op, op.dst, op.src);
      return;
    case 'VOID':
      assembler.loadConst(op.dst, undefined);
      return;
    case 'INC':
      assembler.inc(op.target);
      return;
    case 'DEC':
      assembler.dec(op.target);
      return;
    case 'POST_INC':
      assembler.postInc(op.dst, op.target);
      return;
    case 'POST_DEC':
      assembler.postDec(op.dst, op.target);
      return;
    case 'OBJ_NEW':
      assembler.objNew(op.dst);
      return;
    case 'ARR_NEW':
      assembler.arrNew(op.dst, op.count, op.startSlot);
      return;
    case 'ARR_PUSH':
      assembler.arrPush(op.array, op.src);
      return;
    case 'OBJ_SPREAD':
      assembler.objSpread(op.obj, op.src);
      return;
    case 'GET_PROP':
      assembler.getProp(op.dst, op.obj, op.key);
      return;
    case 'SET_PROP':
      assembler.setProp(op.obj, op.key, op.val, fn.strict);
      return;
    case 'DEL_PROP':
      assembler.delProp(op.dst, op.obj, op.key, fn.strict);
      return;
    case 'IN':
      assembler.hasProp(op.dst, op.key, op.obj);
      return;
    case 'CALL_DIRECT':
      assembler.callDirect(op.dst, op.fnId, op.argCount, op.argStartSlot);
      return;
    case 'CALL':
      assembler.call(op.dst, op.callee, op.argCount, op.argStartSlot);
      return;
    case 'CALL_METHOD':
      assembler.callMethod(op.dst, op.obj, op.key, op.argCount, op.argStartSlot);
      return;
    case 'GET_THIS':
      assembler.getThis(op.dst);
      return;
    case 'MAKE_FUNCTION':
      assembler.makeFunction(op.dst, op.fnId);
      return;
    case 'CELL_NEW':
      assembler.cellNew(op.dst, op.initSrc);
      return;
    case 'CELL_GET':
      assembler.cellGet(op.dst, op.cellSlot);
      return;
    case 'CELL_SET':
      assembler.cellSet(op.cellSlot, op.src);
      return;
    case 'MAKE_CLOSURE':
      assembler.makeClosure(op.dst, op.fnId, op.cellCount, op.cellStartSlot);
      return;
    case 'NEW':
      assembler.construct(op.dst, op.ctor, op.argCount, op.argStartSlot);
      return;
    case 'CALL_ARGS':
      assembler.callArgs(op.dst, op.callee, op.thisVal, op.args);
      return;
    case 'NEW_ARGS':
      assembler.newArgs(op.dst, op.ctor, op.args);
      return;
    case 'SUPER_CALL_ARGS':
      assembler.superCallArgs(op.dst, op.args);
      return;
    case 'MAKE_CLASS':
      assembler.makeClass(
        op.dst,
        op.ctor,
        op.parent,
        requireName(module, op.nameConstIdx, fn, blockId),
      );
      return;
    case 'GET_SUPER':
      assembler.getSuper(op.dst, op.key);
      return;
    case 'CALL_SUPER':
      assembler.callSuper(op.dst, op.key, op.argCount, op.argStartSlot);
      return;
    case 'SUPER_CALL':
      assembler.superCall(op.dst, op.argCount, op.argStartSlot);
      return;
    case 'SET_THIS':
      assembler.setThis(op.src);
      return;
    case 'SET_HOME':
      assembler.setHome(op.closure, op.home);
      return;
    case 'REST_ARGS':
      assembler.restArgs(op.dst, op.start);
      return;
    case 'GET_ARGS':
      assembler.getArgs(op.dst);
      return;
    case 'REQUIRE_OBJECT':
      assembler.requireObject(op.src);
      return;
    case 'ARRAY_REST':
      assembler.arrayRest(op.dst, op.src, op.start);
      return;
    case 'OBJECT_REST':
      assembler.objectRest(op.dst, op.src, op.exclusions);
      return;
    default:
      throw new UnsupportedIrError(op.op, fn.id, blockId);
  }
}

function requireName(
  module: ModuleIR,
  constIdx: number,
  fn: FunctionIR,
  blockId: number,
): string {
  const value = constantToValue(module.constants[constIdx]);
  if (typeof value !== 'string') {
    throw new Error(
      `function ${String(fn.id)} block ${String(blockId)}: constant ${String(constIdx)} is not a global name`,
    );
  }
  return value;
}

function constantToValue(constant: ConstantValue | undefined): unknown {
  if (constant === undefined) throw new Error('constant index out of range');
  switch (constant.kind) {
    case 'null':
      return null;
    case 'undefined':
      return undefined;
    case 'boolean':
      return constant.value;
    case 'number':
      return constant.value;
    case 'bigint':
      return BigInt(constant.value);
    case 'string':
      return constant.value;
    case 'regexp':
      return new RegExp(constant.pattern, constant.flags);
  }
}
