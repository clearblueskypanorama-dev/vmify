import { readSlotsOf, readTerminatorSlots } from '../../ir/spec.js';
import type { BasicBlock, IrOp, IrTerminator } from '../../ir/types.js';
import {
  DYNAMIC_SUPEROP_BASE,
  MAX_DYNAMIC_SUPEROPS,
  COLD_SUPEROPS,
  coldSuperop,
  type ColdSuperopTemplate,
  type DynamicSuperopArg,
  type DynamicSuperopSpec,
  type DynamicSuperopStep,
} from '../../isa/dynamic-superops.js';
import { Op, type OperandKind } from '../../isa/spec.js';
import { deriveSubSeed } from '../../mutation/seed.js';

/**
 * Unified register peephole matcher (`V2-3a`, `docs/IR.md` §5.2).
 *
 * Static fusion and hot-block dynamic superop mining are decided by one scan
 * that produces a single `MatchedSpan[]` per block. Mining only fills gaps the
 * static rules did not claim, so a dynamic site can never shadow a static
 * superop or be allocated for a window that is never emitted.
 */

export interface BranchFusion {
  readonly kind: 'jlt' | 'jgt' | 'jseq' | 'jbitnz';
  readonly a: number;
  readonly b: number;
  readonly elseBlock: number;
  readonly thenBlock: number;
}

export interface AddJumpFusion {
  readonly kind: 'add_jmp';
  readonly dst: number;
  readonly stepSlot: number;
  readonly targetBlock: number;
  readonly keepConst?: { readonly dst: number; readonly constIdx: number };
}

export interface XorUshrFusion {
  readonly kind: 'xor_ushr';
  readonly dst: number;
  readonly shiftSlot: number;
}

export interface RotlFusion {
  readonly kind: 'rotl';
  readonly dst: number;
  readonly from: number;
  readonly shiftSlot: number;
}

export interface DynamicFusion {
  readonly kind: 'dynamic';
  readonly key: string;
  readonly sourceOps: readonly number[];
  readonly spec: DynamicSuperopSpec;
  readonly words: readonly number[];
}

/** Cold semantic fusion (`V2-8b-2`); `'C'` operands are constant-pool indices. */
export interface ColdFusion {
  readonly kind: 'cold';
  readonly template: ColdSuperopTemplate;
  readonly id: number;
  readonly dst: number;
  /** Slot read for `get-prop-const` (object) and `const-add-i32` (lhs). */
  readonly src?: number;
  /** IR constant index of the folded property key. */
  readonly keyConstIdx?: number;
  /** IR constant index of the folded global name. */
  readonly nameConstIdx?: number;
  /** IR constant index of the folded int32 addend. */
  readonly valueConstIdx?: number;
}

export type PeepholeFusion =
  | BranchFusion
  | AddJumpFusion
  | XorUshrFusion
  | RotlFusion
  | DynamicFusion
  | ColdFusion;

export interface MatchedSpan {
  readonly blockId: number;
  /** Index of the first covered IR op. */
  readonly start: number;
  /** Number of IR ops replaced by this span. */
  readonly length: number;
  readonly consumesTerminator: boolean;
  readonly fusion: PeepholeFusion;
}

export interface PeepholeBlock {
  readonly id: number;
  readonly ops: readonly IrOp[];
  readonly terminator: IrTerminator;
  readonly isHotLoop?: boolean;
}

export interface PeepholeScope {
  readonly scopeId: string;
  readonly blocks: readonly PeepholeBlock[];
  /** Function-wide slot read counts; cross-node reads must stay visible. */
  readonly reads: ReadonlyMap<number, number>;
  readonly constNumber: (constIdx: number) => number | undefined;
}

export interface PeepholeOptions {
  readonly fuse?: boolean;
  readonly dynamicSuperops?: boolean;
  /** Fold cold semantic templates (`V2-8b-2`); independent of hot mining. */
  readonly coldSuperops?: boolean;
  readonly seed?: number;
}

export interface RegisterPeepholePlan {
  readonly superops: readonly DynamicSuperopSpec[];
  readonly spans: ReadonlyMap<string, ReadonlyMap<number, readonly MatchedSpan[]>>;
  readonly reads: ReadonlyMap<string, ReadonlyMap<number, number>>;
}

/** Counts every slot read, including terminators, from the IR spec. */
export function countBlockReads(
  blocks: readonly Pick<BasicBlock, 'ops' | 'terminator'>[],
): Map<number, number> {
  const counts = new Map<number, number>();
  const add = (slot: number): void => {
    counts.set(slot, (counts.get(slot) ?? 0) + 1);
  };
  for (const block of blocks) {
    for (const op of block.ops) {
      for (const slot of readSlotsOf(op)) add(slot);
    }
    for (const slot of readTerminatorSlots(block.terminator)) add(slot);
  }
  return counts;
}

type BinarySuperop =
  | 'ADD_I32'
  | 'SUB_I32'
  | 'MUL_I32'
  | 'IMUL32'
  | 'BIT_AND'
  | 'BIT_OR'
  | 'BIT_XOR'
  | 'SHL'
  | 'SHR'
  | 'USHR';

type AllowedOp = BinarySuperop | 'MOV';

const BINARY_SET: ReadonlySet<string> = new Set<BinarySuperop>([
  'ADD_I32',
  'SUB_I32',
  'MUL_I32',
  'IMUL32',
  'BIT_AND',
  'BIT_OR',
  'BIT_XOR',
  'SHL',
  'SHR',
  'USHR',
]);

interface ParsedStep {
  readonly name: AllowedOp;
  readonly dst: number;
  readonly inputs: readonly number[];
}

interface FoldedLayout {
  readonly operands: readonly OperandKind[];
  readonly steps: readonly DynamicSuperopStep[];
  readonly words: readonly number[];
  readonly key: string;
}

interface DynamicDraft {
  readonly blockId: number;
  readonly start: number;
  readonly length: number;
  readonly sourceOps: readonly number[];
  readonly layout: FoldedLayout;
}

interface ScopeDraft {
  readonly scope: PeepholeScope;
  readonly staticSpans: readonly MatchedSpan[];
  readonly dynamic: readonly DynamicDraft[];
}

function reservedTail(block: PeepholeBlock): number {
  const ops = block.ops;
  const last = ops[ops.length - 1];
  if (last === undefined) return 0;
  if (block.terminator.op === 'JMP_IF_FALSE') {
    const cond = block.terminator.condSlot;
    if (last.op === 'SEQ' && last.dst === cond) return 3;
    if ((last.op === 'LT' || last.op === 'GT' || last.op === 'SEQ') && last.dst === cond) {
      return 1;
    }
    return 0;
  }
  if (block.terminator.op !== 'JMP') return 0;
  if (last.op === 'ADD_I32' && last.dst === last.a) return 1;
  if (last.op !== 'MOV') return 0;
  const prev = ops[ops.length - 2];
  if (prev === undefined || prev.op !== 'ADD_I32' || prev.dst !== last.src) return 0;
  if (prev.a === last.dst) return 2;
  const before = ops[ops.length - 4];
  if (ops.length >= 4 && before?.op === 'MOV' && ops[ops.length - 3]?.op === 'CONST') {
    return 4;
  }
  return 0;
}

function matchTail(
  block: PeepholeBlock,
  reads: ReadonlyMap<number, number>,
  constNumber: (constIdx: number) => number | undefined,
): MatchedSpan | null {
  const ops = block.ops;
  const last = ops[ops.length - 1];
  if (last === undefined) return null;
  const term = block.terminator;

  if (term.op === 'JMP_IF_FALSE') {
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
        constNumber(prev1.constIdx) === 0 &&
        ((last.a === prev2.dst && last.b === prev1.dst) ||
          (last.b === prev2.dst && last.a === prev1.dst)) &&
        reads.get(prev2.dst) === 1 &&
        reads.get(prev1.dst) === 1
      ) {
        return {
          blockId: block.id,
          start: ops.length - 3,
          length: 3,
          consumesTerminator: true,
          fusion: {
            kind: 'jbitnz',
            a: prev2.a,
            b: prev2.b,
            elseBlock: term.elseBlock,
            thenBlock: term.thenBlock,
          },
        };
      }
    }

    if ('dst' in last && last.dst === term.condSlot && reads.get(last.dst) === 1) {
      if (last.op === 'LT' || last.op === 'GT' || last.op === 'SEQ') {
        const kind = last.op === 'LT' ? 'jlt' : last.op === 'GT' ? 'jgt' : 'jseq';
        return {
          blockId: block.id,
          start: ops.length - 1,
          length: 1,
          consumesTerminator: true,
          fusion: {
            kind,
            a: last.a,
            b: last.b,
            elseBlock: term.elseBlock,
            thenBlock: term.thenBlock,
          },
        };
      }
    }
    return null;
  }

  if (term.op !== 'JMP') return null;

  if (last.op === 'ADD_I32' && last.dst === last.a) {
    return {
      blockId: block.id,
      start: ops.length - 1,
      length: 1,
      consumesTerminator: true,
      fusion: {
        kind: 'add_jmp',
        dst: last.dst,
        stepSlot: last.b,
        targetBlock: term.targetBlock,
      },
    };
  }

  if (ops.length >= 2 && last.op === 'MOV') {
    const prev = ops[ops.length - 2]!;
    if (prev.op === 'ADD_I32' && prev.dst === last.src && reads.get(prev.dst) === 1) {
      if (prev.a === last.dst) {
        return {
          blockId: block.id,
          start: ops.length - 2,
          length: 2,
          consumesTerminator: true,
          fusion: {
            kind: 'add_jmp',
            dst: last.dst,
            stepSlot: prev.b,
            targetBlock: term.targetBlock,
          },
        };
      }
      if (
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
          return {
            blockId: block.id,
            start: ops.length - 4,
            length: 4,
            consumesTerminator: true,
            fusion: {
              kind: 'add_jmp',
              dst: last.dst,
              stepSlot: prev.b,
              targetBlock: term.targetBlock,
              keepConst: { dst: cst.dst, constIdx: cst.constIdx },
            },
          };
        }
      }
    }
  }
  return null;
}

function matchIntra(
  block: PeepholeBlock,
  start: number,
  limit: number,
  reads: ReadonlyMap<number, number>,
  constNums: ReadonlyMap<number, number>,
): MatchedSpan | null {
  const ops = block.ops;
  const op0 = ops[start];
  if (op0 === undefined) return null;

  if (start + 1 < limit && op0.op === 'USHR') {
    const op1 = ops[start + 1]!;
    if (
      op1.op === 'BIT_XOR' &&
      reads.get(op0.dst) === 1 &&
      op1.dst === op0.a &&
      ((op1.a === op0.a && op1.b === op0.dst) ||
        (op1.b === op0.a && op1.a === op0.dst))
    ) {
      return {
        blockId: block.id,
        start,
        length: 2,
        consumesTerminator: false,
        fusion: { kind: 'xor_ushr', dst: op0.a, shiftSlot: op0.b },
      };
    }
  }

  if (start + 2 < limit && op0.op === 'SHL') {
    const op1 = ops[start + 1]!;
    const op2 = ops[start + 2]!;
    const k1 = constNums.get(op0.b);
    const k2 = op1.op === 'USHR' ? constNums.get(op1.b) : undefined;
    if (
      op1.op === 'USHR' &&
      op2.op === 'BIT_OR' &&
      op0.a === op1.a &&
      k1 !== undefined &&
      k2 !== undefined &&
      k1 > 0 &&
      k1 < 32 &&
      k1 + k2 === 32 &&
      reads.get(op0.dst) === 1 &&
      reads.get(op1.dst) === 1 &&
      ((op2.a === op0.dst && op2.b === op1.dst) ||
        (op2.b === op0.dst && op2.a === op1.dst))
    ) {
      return {
        blockId: block.id,
        start,
        length: 3,
        consumesTerminator: false,
        fusion: {
          kind: 'rotl',
          dst: op2.dst,
          from: op0.a,
          shiftSlot: op0.b,
        },
      };
    }
  }

  return null;
}

function validWindow(
  ops: readonly IrOp[],
  start: number,
  length: number,
  reads: ReadonlyMap<number, number>,
): boolean {
  for (let offset = 0; offset < length; offset++) {
    const op = ops[start + offset];
    if (op === undefined || parseStep(op) === undefined) return false;
    if (offset >= length - 1) continue;
    const dst = 'dst' in op ? op.dst : undefined;
    if (dst === undefined) return false;
    if (reads.get(dst) !== 1) return false;
  }
  return true;
}

function parseStep(op: IrOp): ParsedStep | undefined {
  if (op.op === 'MOV') return { name: 'MOV', dst: op.dst, inputs: [op.src] };
  if (!BINARY_SET.has(op.op)) return undefined;
  const binary = op as Extract<IrOp, { dst: number; a: number; b: number }>;
  return { name: op.op as BinarySuperop, dst: binary.dst, inputs: [binary.a, binary.b] };
}

function foldWindow(
  parsed: readonly ParsedStep[],
  reads: ReadonlyMap<number, number>,
): FoldedLayout {
  const isInternal = parsed.map((step, index) => {
    if (index >= parsed.length - 1) return false;
    if (reads.get(step.dst) !== 1) return false;
    let innerReads = 0;
    for (let next = index + 1; next < parsed.length; next++) {
      for (const input of parsed[next]!.inputs) {
        if (input === step.dst) innerReads += 1;
      }
      if (parsed[next]!.dst === step.dst) break;
    }
    return innerReads === 1;
  });

  const operands: OperandKind[] = [];
  const words: number[] = [];
  const steps: DynamicSuperopStep[] = [];
  const liveTemp = new Map<number, number>();
  let nextTemp = 0;

  for (let index = 0; index < parsed.length; index++) {
    const step = parsed[index]!;
    const resolvedInputs: DynamicSuperopArg[] = step.inputs.map((slot) => {
      const temp = liveTemp.get(slot);
      if (temp !== undefined) {
        liveTemp.delete(slot);
        return { kind: 'temp', index: temp };
      }
      const operandIndex = operands.length;
      operands.push('R');
      words.push(slot);
      return { kind: 'operand', index: operandIndex };
    });

    if (step.name === 'MOV' && resolvedInputs[0]!.kind === 'temp') {
      const srcTemp = resolvedInputs[0]!.index;
      if (isInternal[index]) {
        liveTemp.set(step.dst, srcTemp);
        continue;
      }
      const prev = steps[steps.length - 1];
      if (prev !== undefined && prev.dst.kind === 'temp' && prev.dst.index === srcTemp) {
        const dstIndex = operands.length;
        operands.push('W');
        words.push(step.dst);
        steps[steps.length - 1] = { ...prev, dst: { kind: 'operand', index: dstIndex } };
        liveTemp.delete(step.dst);
        continue;
      }
    }

    if (isInternal[index]) {
      const tempIndex = nextTemp++;
      liveTemp.set(step.dst, tempIndex);
      steps.push({
        op: Op[step.name],
        dst: { kind: 'temp', index: tempIndex },
        inputs: resolvedInputs,
      });
    } else {
      liveTemp.delete(step.dst);
      const dstIndex = operands.length;
      operands.push('W');
      words.push(step.dst);
      steps.push({
        op: Op[step.name],
        dst: { kind: 'operand', index: dstIndex },
        inputs: resolvedInputs,
      });
    }
  }

  const compacted = compactTemps(steps);
  return { operands, steps: compacted, words, key: layoutKey(operands, compacted) };
}

function compactTemps(steps: readonly DynamicSuperopStep[]): DynamicSuperopStep[] {
  const remap = new Map<number, number>();
  const mapArg = (arg: DynamicSuperopArg): DynamicSuperopArg => {
    if (arg.kind !== 'temp') return arg;
    let next = remap.get(arg.index);
    if (next === undefined) {
      next = remap.size;
      remap.set(arg.index, next);
    }
    return { kind: 'temp', index: next };
  };
  return steps.map((step) => ({
    op: step.op,
    dst: mapArg(step.dst),
    inputs: step.inputs.map(mapArg),
  }));
}

function layoutKey(
  operands: readonly OperandKind[],
  steps: readonly DynamicSuperopStep[],
): string {
  const argKey = (arg: DynamicSuperopArg): string =>
    arg.kind === 'temp' ? `t${String(arg.index)}` : `o${String(arg.index)}`;
  const stepKeys = steps.map(
    (step) => `${String(step.op)}:${argKey(step.dst)}=${step.inputs.map(argKey).join(',')}`,
  );
  return `${operands.join('')}|${stepKeys.join(';')}`;
}

function trackConst(
  op: IrOp,
  constNumber: (constIdx: number) => number | undefined,
  constNums: Map<number, number>,
): void {
  if (op.op === 'CONST') {
    const value = constNumber(op.constIdx);
    if (value !== undefined) {
      constNums.set(op.dst, value);
      return;
    }
  }
  if ('dst' in op && typeof op.dst === 'number') constNums.delete(op.dst);
  else if ('target' in op && typeof op.target === 'number') constNums.delete(op.target);
}

interface ColdMatch {
  readonly length: number;
  readonly fusion: ColdFusion;
}

/**
 * Matches a cold semantic window. Only single-use `CONST`/`LOAD_GLOBAL`
 * temporaries feed the consumer, and the constant must sit immediately before
 * it, so folding cannot drop a value another instruction still reads.
 */
function matchCold(
  ops: readonly IrOp[],
  index: number,
  limit: number,
  reads: ReadonlyMap<number, number>,
): ColdMatch | null {
  const first = ops[index];
  if (first === undefined) return null;

  if (first.op === 'CONST' && index + 1 < limit && reads.get(first.dst) === 1) {
    const next = ops[index + 1]!;
    if (next.op === 'GET_PROP' && next.key === first.dst && next.obj !== first.dst) {
      return {
        length: 2,
        fusion: {
          kind: 'cold',
          template: 'get-prop-const',
          id: coldSuperop('get-prop-const').id,
          dst: next.dst,
          src: next.obj,
          keyConstIdx: first.constIdx,
        },
      };
    }
    if (next.op === 'ADD_I32') {
      const src =
        next.b === first.dst ? next.a : next.a === first.dst ? next.b : undefined;
      if (src !== undefined && src !== first.dst) {
        return {
          length: 2,
          fusion: {
            kind: 'cold',
            template: 'const-add-i32',
            id: coldSuperop('const-add-i32').id,
            dst: next.dst,
            src,
            valueConstIdx: first.constIdx,
          },
        };
      }
    }
  }

  if (first.op === 'LOAD_GLOBAL' && index + 2 < limit && reads.get(first.dst) === 1) {
    const key = ops[index + 1]!;
    const get = ops[index + 2]!;
    if (
      key.op === 'CONST' &&
      get.op === 'GET_PROP' &&
      first.dst !== key.dst &&
      get.obj === first.dst &&
      get.key === key.dst &&
      reads.get(key.dst) === 1
    ) {
      return {
        length: 3,
        fusion: {
          kind: 'cold',
          template: 'load-global-prop',
          id: coldSuperop('load-global-prop').id,
          dst: get.dst,
          nameConstIdx: first.nameConstIdx,
          keyConstIdx: key.constIdx,
        },
      };
    }
  }

  return null;
}

/** True when a static fusion starts inside the window and would be shadowed. */
function shadowsStaticFusion(
  block: PeepholeBlock,
  start: number,
  length: number,
  limit: number,
  reads: ReadonlyMap<number, number>,
  constNums: ReadonlyMap<number, number>,
): boolean {
  for (let offset = 1; offset < length; offset++) {
    if (start + offset >= limit) return false;
    if (matchIntra(block, start + offset, limit, reads, constNums) !== null) return true;
  }
  return false;
}

function draftScope(scope: PeepholeScope, options: PeepholeOptions): ScopeDraft {
  const fuse = options.fuse ?? true;
  const dynamic = options.dynamicSuperops === true;
  const cold = options.coldSuperops === true;
  const staticSpans: MatchedSpan[] = [];
  const dynamicDrafts: DynamicDraft[] = [];

  for (const block of scope.blocks) {
    const ops = block.ops;
    const tail = fuse ? matchTail(block, scope.reads, scope.constNumber) : null;
    const staticLimit = tail?.start ?? ops.length;
    const dynamicLimit = ops.length - reservedTail(block);
    const windowLimit = Math.min(staticLimit, dynamicLimit);
    const constNums = new Map<number, number>();
    let index = 0;

    while (index < staticLimit) {
      if (fuse) {
        const matched = matchIntra(block, index, staticLimit, scope.reads, constNums);
        if (matched !== null) {
          staticSpans.push(matched);
          if (matched.fusion.kind === 'xor_ushr') {
            constNums.delete(matched.fusion.dst);
          } else if (matched.fusion.kind === 'rotl') {
            constNums.delete(matched.fusion.dst);
          }
          index += matched.length;
          continue;
        }
      }

      if (dynamic && block.isHotLoop === true && index < windowLimit) {
        let length = 0;
        if (index + 3 <= windowLimit && validWindow(ops, index, 3, scope.reads)) length = 3;
        else if (index + 2 <= windowLimit && validWindow(ops, index, 2, scope.reads)) length = 2;
        if (length > 0) {
          const parsed: ParsedStep[] = [];
          for (let offset = 0; offset < length; offset++) {
            parsed.push(parseStep(ops[index + offset]!)!);
          }
          const layout = foldWindow(parsed, scope.reads);
          dynamicDrafts.push({
            blockId: block.id,
            start: index,
            length,
            sourceOps: parsed.map((step) => Op[step.name]),
            layout,
          });
          index += length;
          continue;
        }
      }

      if (cold && block.isHotLoop !== true) {
        const matched = matchCold(ops, index, staticLimit, scope.reads);
        if (
          matched !== null &&
          !shadowsStaticFusion(
            block,
            index,
            matched.length,
            staticLimit,
            scope.reads,
            constNums,
          )
        ) {
          staticSpans.push({
            blockId: block.id,
            start: index,
            length: matched.length,
            consumesTerminator: false,
            fusion: matched.fusion,
          });
          for (let offset = 0; offset < matched.length; offset++) {
            trackConst(ops[index + offset]!, scope.constNumber, constNums);
          }
          index += matched.length;
          continue;
        }
      }

      trackConst(ops[index]!, scope.constNumber, constNums);
      index += 1;
    }

    if (tail !== null) staticSpans.push(tail);
  }

  return { scope, staticSpans, dynamic: dynamicDrafts };
}

function allocateSuperops(
  drafts: readonly ScopeDraft[],
  seed: number,
): {
  readonly superops: readonly DynamicSuperopSpec[];
  readonly specByKey: ReadonlyMap<string, DynamicSuperopSpec>;
} {
  const counts = new Map<string, number>();
  const layouts = new Map<string, FoldedLayout>();
  for (const draft of drafts) {
    for (const entry of draft.dynamic) {
      counts.set(entry.layout.key, (counts.get(entry.layout.key) ?? 0) + 1);
      layouts.set(entry.layout.key, entry.layout);
    }
  }

  const ranked = [...layouts.keys()]
    .sort((left, right) => {
      const byCount = (counts.get(right) ?? 0) - (counts.get(left) ?? 0);
      if (byCount !== 0) return byCount;
      return deriveSubSeed(seed, `dyn:${left}`) - deriveSubSeed(seed, `dyn:${right}`);
    })
    .slice(0, MAX_DYNAMIC_SUPEROPS);

  const hot = ranked.map((key, index) => {
    const layout = layouts.get(key)!;
    return {
      id: DYNAMIC_SUPEROP_BASE + index,
      operands: layout.operands,
      steps: layout.steps,
    };
  });
  const specByKey = new Map<string, DynamicSuperopSpec>();
  ranked.forEach((key, index) => specByKey.set(key, hot[index]!));
  return { superops: [...hot, ...coldSpecs(drafts)], specByKey };
}

function coldSpecs(drafts: readonly ScopeDraft[]): DynamicSuperopSpec[] {
  const used = new Set<ColdSuperopTemplate>();
  for (const draft of drafts) {
    for (const span of draft.staticSpans) {
      if (span.fusion.kind === 'cold') used.add(span.fusion.template);
    }
  }
  return COLD_SUPEROPS.filter((definition) => used.has(definition.template)).map(
    (definition) => ({
      id: definition.id,
      operands: definition.operands,
      template: definition.template,
      steps: coldEffectSteps(definition.template),
    }),
  );
}

/** Read/write effects for the validator; cold arms ignore these steps. */
function coldEffectSteps(template: ColdSuperopTemplate): readonly DynamicSuperopStep[] {
  switch (template) {
    case 'load-global-prop':
      return [{ op: Op.LOAD_GLOBAL, dst: { kind: 'operand', index: 0 }, inputs: [] }];
    case 'get-prop-const':
      return [
        {
          op: Op.GET_PROP,
          dst: { kind: 'operand', index: 0 },
          inputs: [{ kind: 'operand', index: 1 }],
        },
      ];
    case 'const-add-i32':
      return [
        {
          op: Op.ADD_I32,
          dst: { kind: 'operand', index: 0 },
          inputs: [{ kind: 'operand', index: 1 }],
        },
      ];
  }
}

/** Matches one block, then allocates dynamic ids across every scope. */
export function buildRegisterPeepholePlan(
  scopes: readonly PeepholeScope[],
  options: PeepholeOptions = {},
): RegisterPeepholePlan {
  const drafts = scopes.map((scope) => draftScope(scope, options));
  const { superops, specByKey } = allocateSuperops(
    drafts,
    options.seed ?? 0,
  );

  const spans = new Map<string, ReadonlyMap<number, readonly MatchedSpan[]>>();
  const reads = new Map<string, ReadonlyMap<number, number>>();
  for (const draft of drafts) {
    const byBlock = new Map<number, MatchedSpan[]>();
    const push = (span: MatchedSpan): void => {
      const list = byBlock.get(span.blockId);
      if (list === undefined) byBlock.set(span.blockId, [span]);
      else list.push(span);
    };
    for (const span of draft.staticSpans) push(span);
    for (const entry of draft.dynamic) {
      const spec = specByKey.get(entry.layout.key);
      if (spec === undefined) continue;
      push({
        blockId: entry.blockId,
        start: entry.start,
        length: entry.length,
        consumesTerminator: false,
        fusion: {
          kind: 'dynamic',
          key: entry.layout.key,
          sourceOps: entry.sourceOps,
          spec,
          words: entry.layout.words,
        },
      });
    }

    for (const [blockId, list] of byBlock) {
      list.sort((left, right) => left.start - right.start);
      for (let index = 1; index < list.length; index++) {
        const previous = list[index - 1]!;
        if (previous.start + previous.length > list[index]!.start) {
          throw new RangeError(
            `peephole spans overlap in ${draft.scope.scopeId} block ${String(blockId)}`,
          );
        }
      }
      byBlock.set(blockId, list);
    }
    spans.set(draft.scope.scopeId, byBlock);
    reads.set(draft.scope.scopeId, draft.scope.reads);
  }

  return { superops, spans, reads };
}
