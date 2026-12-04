import type { ConstantValue, IrOp, IrTerminator } from '../../ir/types.js';
import type { Assembler } from '../../runtime/encode.js';

/**
 * Register opcode emission (`V2-3a`).
 *
 * This is the single place that maps `IrOp` to the word-encoded ISA. The
 * legacy block emitter delegates here, and the v2 register compiler consumes
 * the same function, so an opcode cannot be supported in one path and missing
 * in the other.
 */

export class UnsupportedIrError extends Error {
  constructor(
    readonly kind: string,
    readonly fnId: number,
    readonly blockId: number | null,
  ) {
    super(
      `unsupported IR node "${kind}" in function ${String(fnId)}${blockId === null ? '' : ` block ${String(blockId)}`}`,
    );
    this.name = 'UnsupportedIrError';
  }
}

export function emitRegisterOp(
  assembler: Assembler,
  module: { readonly constants: readonly ConstantValue[] },
  fnId: number,
  blockId: number,
  strict: boolean,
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
      assembler.loadGlobal(op.dst, requireName(module, op.nameConstIdx, fnId, blockId));
      return;
    case 'TYPEOF_GLOBAL':
      assembler.typeofGlobal(op.dst, requireName(module, op.nameConstIdx, fnId, blockId));
      return;
    case 'STORE_GLOBAL':
      assembler.storeGlobal(
        requireName(module, op.nameConstIdx, fnId, blockId),
        op.src,
        strict,
      );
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
      assembler.setProp(op.obj, op.key, op.val, strict);
      return;
    case 'DEL_PROP':
      assembler.delProp(op.dst, op.obj, op.key, strict);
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
        requireName(module, op.nameConstIdx, fnId, blockId),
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
    // Dead IR: lowering never produces these and the ISA has no opcode for
    // them. Rejecting them explicitly keeps the switch exhaustive instead of
    // letting a `default` hide the gap (`docs/IR.md` §4.20).
    case 'INSTANCEOF':
    case 'GET_KEYS':
    case 'NEW_TARGET':
      throw new UnsupportedIrError(op.op, fnId, blockId);
    default: {
      const unhandled = op satisfies never;
      throw new UnsupportedIrError(
        (unhandled as { readonly op: string }).op,
        fnId,
        blockId,
      );
    }
  }
}

/** Emits a terminator that stays inside one node. */
export function emitRegisterTerminator(
  assembler: Assembler,
  fnId: number,
  blockId: number,
  terminator: IrTerminator,
  labelOf: (targetBlock: number) => number,
): void {
  switch (terminator.op) {
    case 'JMP':
      assembler.jump(labelOf(terminator.targetBlock));
      return;
    case 'JMP_IF_FALSE':
      assembler.jumpIfFalse(terminator.condSlot, labelOf(terminator.elseBlock));
      assembler.jump(labelOf(terminator.thenBlock));
      return;
    case 'RET':
      assembler.ret(terminator.valSlot);
      return;
    case 'THROW':
      assembler.throwValue(terminator.errSlot);
      return;
    case 'AWAIT':
      assembler.awaitAt(terminator.dstSlot, terminator.promiseSlot, labelOf(terminator.resumeBlock));
      return;
    case 'MESH_JUMP':
      throw new Error(
        `mesh jump in function ${String(fnId)} block ${String(blockId)} needs the mesh emitter`,
      );
    case 'END_FINALLY':
      throw new UnsupportedIrError('END_FINALLY', fnId, blockId);
  }
}

/** Emits a terminator that may cross into another mesh node. */
export function emitRegisterMeshTerminator(
  assembler: Assembler,
  fnId: number,
  blockId: number,
  terminator: IrTerminator,
  labelsByNode: readonly ReadonlyMap<number, number>[],
  nodeIndex: number,
): void {
  if (terminator.op === 'MESH_JUMP') {
    const targetLabels = labelsByNode[terminator.targetNodeId];
    if (targetLabels === undefined) {
      throw new Error(
        `mesh: function ${String(fnId)} block ${String(blockId)} targets node ${String(terminator.targetNodeId)} outside the mesh`,
      );
    }
    const label = targetLabels.get(terminator.targetBlock);
    if (label === undefined) {
      throw new Error(
        `mesh: function ${String(fnId)} block ${String(blockId)} targets unknown block ${String(terminator.targetBlock)} in node ${String(terminator.targetNodeId)}`,
      );
    }
    assembler.meshJump(terminator.targetNodeId, label);
    return;
  }
  emitRegisterTerminator(assembler, fnId, blockId, terminator, (targetBlock) => {
    const label = labelsByNode[nodeIndex]?.get(targetBlock);
    if (label === undefined) {
      throw new Error(
        `function ${String(fnId)} block ${String(blockId)} branches to unknown block ${String(targetBlock)}`,
      );
    }
    return label;
  });
}

function requireName(
  module: { readonly constants: readonly ConstantValue[] },
  constIdx: number,
  fnId: number,
  blockId: number,
): string {
  const value = constantToValue(module.constants[constIdx]);
  if (typeof value !== 'string') {
    throw new Error(
      `function ${String(fnId)} block ${String(blockId)}: constant ${String(constIdx)} is not a global name`,
    );
  }
  return value;
}

export function constantToValue(constant: ConstantValue | undefined): unknown {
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
