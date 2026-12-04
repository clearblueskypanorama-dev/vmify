import type { BasicBlock, FunctionIR, IrOp, IrTerminator, ModuleIR } from '../ir/types.js';
import type { DynamicSuperopSite } from '../isa/dynamic-superops.js';
import type { Assembler } from '../runtime/encode.js';
import type { NodeAssignment, SuperopPattern, SuperopPlan } from './types.js';

export type SuperopName = 'JLT' | 'JGT' | 'JSEQ' | 'JBITNZ' | 'ADD_JMP' | 'XOR_USHR' | 'ROTL';

const SUPEROP_META: Record<SuperopName, { id: number; opcodes: string[] }> = {
  JLT: { id: 23, opcodes: ['LT', 'JMP_IF_FALSE'] },
  JGT: { id: 24, opcodes: ['GT', 'JMP_IF_FALSE'] },
  JSEQ: { id: 25, opcodes: ['SEQ', 'JMP_IF_FALSE'] },
  JBITNZ: { id: 26, opcodes: ['BIT_AND', 'SEQ', 'JMP_IF_FALSE'] },
  XOR_USHR: { id: 27, opcodes: ['USHR', 'BIT_XOR'] },
  ROTL: { id: 28, opcodes: ['SHL', 'USHR', 'BIT_OR'] },
  ADD_JMP: { id: 29, opcodes: ['ADD_I32', 'JMP'] },
};

function addSlotRead(counts: Map<number, number>, slot: number): void {
  counts.set(slot, (counts.get(slot) ?? 0) + 1);
}

/** Counts every slot read across all blocks of a function for safe dead-temp checks. */
export function countSlotReads(fn: FunctionIR): Map<number, number> {
  const counts = new Map<number, number>();
  for (const block of fn.blocks) {
    for (const op of block.ops) {
      switch (op.op) {
        case 'MOV':
        case 'CHECK_TDZ':
        case 'STORE_GLOBAL':
        case 'CELL_NEW':
        case 'CELL_GET':
        case 'NEG':
        case 'POS':
        case 'NOT':
        case 'BIT_NOT':
        case 'TYPEOF':
        case 'VOID':
        case 'GET_KEYS':
        case 'REQUIRE_OBJECT':
        case 'SET_THIS':
          addSlotRead(counts, 'src' in op ? op.src : 'initSrc' in op ? op.initSrc : 'cellSlot' in op ? op.cellSlot : op.obj);
          break;
        case 'CELL_SET':
          addSlotRead(counts, op.cellSlot);
          addSlotRead(counts, op.src);
          break;
        case 'INC':
        case 'DEC':
        case 'POST_INC':
        case 'POST_DEC':
          addSlotRead(counts, op.target);
          break;
        case 'ADD_ANY':
        case 'ADD_I32':
        case 'SUB_I32':
        case 'MUL_I32':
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
          addSlotRead(counts, op.a);
          addSlotRead(counts, op.b);
          break;
        case 'IN':
          addSlotRead(counts, op.key);
          addSlotRead(counts, op.obj);
          break;
        case 'INSTANCEOF':
          addSlotRead(counts, op.lhs);
          addSlotRead(counts, op.rhs);
          break;
        case 'ARR_NEW':
          for (let i = 0; i < op.count; i++) addSlotRead(counts, op.startSlot + i);
          break;
        case 'ARR_PUSH':
          addSlotRead(counts, op.array);
          addSlotRead(counts, op.src);
          break;
        case 'OBJ_SPREAD':
          addSlotRead(counts, op.obj);
          addSlotRead(counts, op.src);
          break;
        case 'GET_PROP':
        case 'DEL_PROP':
          addSlotRead(counts, op.obj);
          addSlotRead(counts, op.key);
          break;
        case 'SET_PROP':
          addSlotRead(counts, op.obj);
          addSlotRead(counts, op.key);
          addSlotRead(counts, op.val);
          break;
        case 'MAKE_CLOSURE':
          for (let i = 0; i < op.cellCount; i++) addSlotRead(counts, op.cellStartSlot + i);
          break;
        case 'CALL':
          addSlotRead(counts, op.callee);
          for (let i = 0; i < op.argCount; i++) addSlotRead(counts, op.argStartSlot + i);
          break;
        case 'CALL_DIRECT':
          for (let i = 0; i < op.argCount; i++) addSlotRead(counts, op.argStartSlot + i);
          break;
        case 'CALL_METHOD':
          addSlotRead(counts, op.obj);
          addSlotRead(counts, op.key);
          for (let i = 0; i < op.argCount; i++) addSlotRead(counts, op.argStartSlot + i);
          break;
        case 'NEW':
          addSlotRead(counts, op.ctor);
          for (let i = 0; i < op.argCount; i++) addSlotRead(counts, op.argStartSlot + i);
          break;
        case 'CALL_ARGS':
          addSlotRead(counts, op.callee);
          addSlotRead(counts, op.thisVal);
          addSlotRead(counts, op.args);
          break;
        case 'NEW_ARGS':
          addSlotRead(counts, op.ctor);
          addSlotRead(counts, op.args);
          break;
        case 'SUPER_CALL_ARGS':
          addSlotRead(counts, op.args);
          break;
        case 'MAKE_CLASS':
          addSlotRead(counts, op.ctor);
          addSlotRead(counts, op.parent);
          break;
        case 'GET_SUPER':
          addSlotRead(counts, op.key);
          break;
        case 'CALL_SUPER':
          addSlotRead(counts, op.key);
          for (let i = 0; i < op.argCount; i++) addSlotRead(counts, op.argStartSlot + i);
          break;
        case 'SUPER_CALL':
          for (let i = 0; i < op.argCount; i++) addSlotRead(counts, op.argStartSlot + i);
          break;
        case 'SET_HOME':
          addSlotRead(counts, op.closure);
          addSlotRead(counts, op.home);
          break;
        case 'ARRAY_REST':
          addSlotRead(counts, op.src);
          break;
        case 'OBJECT_REST':
          addSlotRead(counts, op.src);
          addSlotRead(counts, op.exclusions);
          break;
        case 'CONST':
        case 'LOAD_UNINIT':
        case 'LOAD_GLOBAL':
        case 'TYPEOF_GLOBAL':
        case 'OBJ_NEW':
        case 'GET_THIS':
        case 'GET_ARGS':
        case 'MAKE_FUNCTION':
        case 'NEW_TARGET':
        case 'REST_ARGS':
          break;
      }
    }
    switch (block.terminator.op) {
      case 'JMP_IF_FALSE':
        addSlotRead(counts, block.terminator.condSlot);
        break;
      case 'RET':
        addSlotRead(counts, block.terminator.valSlot);
        break;
      case 'THROW':
        addSlotRead(counts, block.terminator.errSlot);
        break;
      case 'AWAIT':
        addSlotRead(counts, block.terminator.promiseSlot);
        break;
      case 'JMP':
      case 'MESH_JUMP':
      case 'END_FINALLY':
        break;
    }
  }
  return counts;
}

function isZeroConst(module: ModuleIR, constIdx: number): boolean {
  const c = module.constants[constIdx];
  return c?.kind === 'number' && Object.is(c.value, 0);
}

function numberConstOf(module: ModuleIR, op: IrOp | undefined): number | undefined {
  if (op?.op !== 'CONST') return undefined;
  const c = module.constants[op.constIdx];
  return c?.kind === 'number' ? c.value : undefined;
}

/** Scans assigned blocks and reports frequency of fusible Phase 1 superoperator idioms. */
export function mineRegisterSuperoperators(
  assignment: NodeAssignment,
  module?: ModuleIR,
): SuperopPlan {
  if (!assignment.superopsEnabled) return { patterns: [] };

  const counts = new Map<SuperopName, number>();
  const bump = (name: SuperopName): void => {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  };

  for (const fn of assignment.functions) {
    const allowed = assignment.assignedBlocks.get(fn.id);
    const reads = countSlotReads(fn);
    for (const block of fn.blocks) {
      if (allowed !== undefined && !allowed.has(block.id)) continue;
      const ops = block.ops;
      const last = ops[ops.length - 1];
      const term = block.terminator;

      if (term.op === 'JMP_IF_FALSE' && last !== undefined) {
        if (
          ops.length >= 3 &&
          last.op === 'SEQ' &&
          last.dst === term.condSlot &&
          reads.get(last.dst) === 1
        ) {
          const prev1 = ops[ops.length - 2]!;
          const prev2 = ops[ops.length - 3]!;
          if (
            prev2.op === 'BIT_AND' &&
            prev1.op === 'CONST' &&
            (module === undefined || isZeroConst(module, prev1.constIdx)) &&
            ((last.a === prev2.dst && last.b === prev1.dst) ||
              (last.b === prev2.dst && last.a === prev1.dst)) &&
            reads.get(prev2.dst) === 1 &&
            reads.get(prev1.dst) === 1
          ) {
            bump('JBITNZ');
          } else {
            bump('JSEQ');
          }
        } else if (last.op === 'LT' && last.dst === term.condSlot && reads.get(last.dst) === 1) {
          bump('JLT');
        } else if (last.op === 'GT' && last.dst === term.condSlot && reads.get(last.dst) === 1) {
          bump('JGT');
        } else if (last.op === 'SEQ' && last.dst === term.condSlot && reads.get(last.dst) === 1) {
          bump('JSEQ');
        }
      } else if (term.op === 'JMP' && last !== undefined) {
        if (last.op === 'ADD_I32' && last.dst === last.a) {
          bump('ADD_JMP');
        } else if (ops.length >= 2 && last.op === 'MOV') {
          const prev = ops[ops.length - 2]!;
          if (prev.op === 'ADD_I32' && prev.dst === last.src && reads.get(prev.dst) === 1) {
            if (prev.a === last.dst) {
              bump('ADD_JMP');
            } else if (
              ops.length >= 4 &&
              ops[ops.length - 4]!.op === 'MOV' &&
              ops[ops.length - 3]!.op === 'CONST'
            ) {
              const mov = ops[ops.length - 4] as Extract<IrOp, { op: 'MOV' }>;
              const cst = ops[ops.length - 3] as Extract<IrOp, { op: 'CONST' }>;
              if (
                mov.src === last.dst &&
                mov.dst === prev.a &&
                reads.get(mov.dst) === 1 &&
                cst.dst === prev.b &&
                cst.dst !== mov.dst &&
                cst.dst !== last.dst
              ) {
                bump('ADD_JMP');
              }
            }
          }
        }
      }

      for (let i = 0; i + 1 < ops.length; i++) {
        const op0 = ops[i]!;
        const op1 = ops[i + 1]!;
        if (
          op0.op === 'USHR' &&
          op1.op === 'BIT_XOR' &&
          reads.get(op0.dst) === 1 &&
          ((op1.a === op0.a && op1.b === op0.dst) || (op1.b === op0.a && op1.a === op0.dst)) &&
          op1.dst === op0.a
        ) {
          bump('XOR_USHR');
        }
        if (i + 2 < ops.length) {
          const op2 = ops[i + 2]!;
          if (
            op0.op === 'SHL' &&
            op1.op === 'USHR' &&
            op2.op === 'BIT_OR' &&
            op0.a === op1.a &&
            reads.get(op0.dst) === 1 &&
            reads.get(op1.dst) === 1 &&
            ((op2.a === op0.dst && op2.b === op1.dst) || (op2.b === op0.dst && op2.a === op1.dst))
          ) {
            bump('ROTL');
          }
        }
      }
    }
  }

  const patterns: SuperopPattern[] = [];
  for (const [name, frequency] of counts) {
    const meta = SUPEROP_META[name];
    patterns.push({
      id: meta.id,
      name,
      opcodes: meta.opcodes,
      frequency,
    });
  }
  patterns.sort((a, b) => a.id - b.id);
  return { patterns };
}

export interface FusedEmitCallbacks {
  emitOp(op: IrOp): void;
  emitTerminator(terminator: IrTerminator): void;
  labelFor(blockId: number): number;
}

/**
 * Emits one basic block with safe peephole superoperator fusion and fallthrough elision.
 */
export function emitBlockWithSuperops(
  assembler: Assembler,
  module: ModuleIR,
  block: BasicBlock,
  nextBlockId: number | null,
  reads: ReadonlyMap<number, number>,
  enabled: ReadonlySet<string>,
  cb: FusedEmitCallbacks,
  dynamic?: readonly DynamicSuperopSite[],
): void {
  const ops = block.ops;
  const term = block.terminator;
  const dynamicAt =
    dynamic === undefined ? undefined : new Map(dynamic.map((site) => [site.start, site]));

  // Determine if the tail ops fuse with the block terminator.
  let tailCut = ops.length;
  let emitFusedTerminator: (() => void) | null = null;

  const emitThenJump = (thenBlock: number): void => {
    if (thenBlock !== nextBlockId) {
      assembler.jump(cb.labelFor(thenBlock));
    }
  };

  if (term.op === 'JMP_IF_FALSE' && ops.length >= 1) {
    const last = ops[ops.length - 1]!;
    if (
      enabled.has('JBITNZ') &&
      ops.length >= 3 &&
      last.op === 'SEQ' &&
      last.dst === term.condSlot &&
      reads.get(last.dst) === 1
    ) {
      const prev1 = ops[ops.length - 2]!;
      const prev2 = ops[ops.length - 3]!;
      if (
        prev2.op === 'BIT_AND' &&
        prev1.op === 'CONST' &&
        isZeroConst(module, prev1.constIdx) &&
        ((last.a === prev2.dst && last.b === prev1.dst) ||
          (last.b === prev2.dst && last.a === prev1.dst)) &&
        reads.get(prev2.dst) === 1 &&
        reads.get(prev1.dst) === 1
      ) {
        tailCut = ops.length - 3;
        const a = prev2.a;
        const b = prev2.b;
        const elseLabel = cb.labelFor(term.elseBlock);
        const thenBlock = term.thenBlock;
        emitFusedTerminator = () => {
          assembler.jbitnz(a, b, elseLabel);
          emitThenJump(thenBlock);
        };
      }
    }

    if (
      emitFusedTerminator === null &&
      'dst' in last &&
      last.dst === term.condSlot &&
      reads.get(last.dst) === 1
    ) {
      if (enabled.has('JLT') && last.op === 'LT') {
        tailCut = ops.length - 1;
        const { a, b } = last;
        const elseLabel = cb.labelFor(term.elseBlock);
        const thenBlock = term.thenBlock;
        emitFusedTerminator = () => {
          assembler.jlt(a, b, elseLabel);
          emitThenJump(thenBlock);
        };
      } else if (enabled.has('JGT') && last.op === 'GT') {
        tailCut = ops.length - 1;
        const { a, b } = last;
        const elseLabel = cb.labelFor(term.elseBlock);
        const thenBlock = term.thenBlock;
        emitFusedTerminator = () => {
          assembler.jgt(a, b, elseLabel);
          emitThenJump(thenBlock);
        };
      } else if (enabled.has('JSEQ') && last.op === 'SEQ') {
        tailCut = ops.length - 1;
        const { a, b } = last;
        const elseLabel = cb.labelFor(term.elseBlock);
        const thenBlock = term.thenBlock;
        emitFusedTerminator = () => {
          assembler.jseq(a, b, elseLabel);
          emitThenJump(thenBlock);
        };
      }
    }
  } else if (enabled.has('ADD_JMP') && term.op === 'JMP' && ops.length >= 1) {
    const last = ops[ops.length - 1]!;
    if (last.op === 'ADD_I32' && last.dst === last.a) {
      tailCut = ops.length - 1;
      const { dst, b } = last;
      const target = cb.labelFor(term.targetBlock);
      emitFusedTerminator = () => assembler.addJmp(dst, b, target);
    } else if (ops.length >= 2 && last.op === 'MOV') {
      const prev = ops[ops.length - 2]!;
      if (prev.op === 'ADD_I32' && prev.dst === last.src && reads.get(prev.dst) === 1) {
        if (prev.a === last.dst) {
          tailCut = ops.length - 2;
          const dst = last.dst;
          const step = prev.b;
          const target = cb.labelFor(term.targetBlock);
          emitFusedTerminator = () => assembler.addJmp(dst, step, target);
        } else if (
          ops.length >= 4 &&
          ops[ops.length - 4]!.op === 'MOV' &&
          ops[ops.length - 3]!.op === 'CONST'
        ) {
          const mov = ops[ops.length - 4] as Extract<IrOp, { op: 'MOV' }>;
          const cst = ops[ops.length - 3] as Extract<IrOp, { op: 'CONST' }>;
          if (
            mov.src === last.dst &&
            mov.dst === prev.a &&
            reads.get(mov.dst) === 1 &&
            cst.dst === prev.b &&
            cst.dst !== mov.dst &&
            cst.dst !== last.dst
          ) {
            // Keep CONST so `step` is initialized, drop MOV/ADD_I32/MOV.
            tailCut = ops.length - 4;
            const dst = last.dst;
            const step = prev.b;
            const target = cb.labelFor(term.targetBlock);
            emitFusedTerminator = () => {
              cb.emitOp(cst);
              assembler.addJmp(dst, step, target);
            };
          }
        }
      }
    }
  }

  // Track known numeric constant values per slot within this block for ROTL verification.
  const constNums = new Map<number, number>();
  for (let i = 0; i < tailCut; ) {
    const op0 = ops[i]!;

    // Intra-block XOR_USHR: USHR(t, x, k) + BIT_XOR(x, x, t)
    if (enabled.has('XOR_USHR') && i + 1 < tailCut && op0.op === 'USHR') {
      const op1 = ops[i + 1]!;
      if (
        op1.op === 'BIT_XOR' &&
        reads.get(op0.dst) === 1 &&
        op1.dst === op0.a &&
        ((op1.a === op0.a && op1.b === op0.dst) || (op1.b === op0.a && op1.a === op0.dst))
      ) {
        assembler.xorUshr(op0.a, op0.b);
        constNums.delete(op0.a);
        i += 2;
        continue;
      }
    }

    // Intra-block ROTL: SHL(t0, x, k1) + USHR(t1, x, k2) + BIT_OR(dst, t0, t1) where k1 + k2 === 32
    if (enabled.has('ROTL') && i + 2 < tailCut && op0.op === 'SHL') {
      const op1 = ops[i + 1]!;
      const op2 = ops[i + 2]!;
      const k1Val = constNums.get(op0.b);
      const k2Val = op1.op === 'USHR' ? constNums.get(op1.b) : undefined;
      if (
        op1.op === 'USHR' &&
        op2.op === 'BIT_OR' &&
        op0.a === op1.a &&
        k1Val !== undefined &&
        k2Val !== undefined &&
        k1Val > 0 &&
        k1Val < 32 &&
        k1Val + k2Val === 32 &&
        reads.get(op0.dst) === 1 &&
        reads.get(op1.dst) === 1 &&
        ((op2.a === op0.dst && op2.b === op1.dst) || (op2.b === op0.dst && op2.a === op1.dst))
      ) {
        if (op2.dst !== op0.a) assembler.move(op2.dst, op0.a);
        assembler.rotl(op2.dst, op0.b);
        constNums.delete(op2.dst);
        i += 3;
        continue;
      }
    }

    const site = dynamicAt?.get(i);
    if (site !== undefined && i + site.length <= tailCut) {
      assembler.dynamicSuperop(site.spec.id, site.words);
      for (const step of site.spec.steps) {
        if (step.dst.kind === 'operand') {
          constNums.delete(site.words[step.dst.index]!);
        }
      }
      i += site.length;
      continue;
    }

    cb.emitOp(op0);
    const numVal = numberConstOf(module, op0);
    if (numVal !== undefined && 'dst' in op0) {
      constNums.set(op0.dst, numVal);
    } else if ('dst' in op0 && typeof op0.dst === 'number') {
      constNums.delete(op0.dst);
    } else if ('target' in op0 && typeof op0.target === 'number') {
      constNums.delete(op0.target);
    }
    i += 1;
  }

  if (emitFusedTerminator !== null) {
    emitFusedTerminator();
    return;
  }

  // Fallthrough elision for non-final blocks jumping directly to the next block.
  if (term.op === 'JMP' && term.targetBlock === nextBlockId && nextBlockId !== null) {
    return;
  }
  if (term.op === 'JMP_IF_FALSE' && term.thenBlock === nextBlockId && nextBlockId !== null) {
    assembler.jumpIfFalse(term.condSlot, cb.labelFor(term.elseBlock));
    return;
  }
  cb.emitTerminator(term);
}
