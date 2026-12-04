import type { BasicBlock, FunctionIR, IrOp } from '../ir/types.js';
import {
  DYNAMIC_SUPEROP_BASE,
  MAX_DYNAMIC_SUPEROPS,
  type DynamicSuperopArg,
  type DynamicSuperopSite,
  type DynamicSuperopSpec,
  type DynamicSuperopStep,
  type DynamicSuperopSites,
} from '../isa/dynamic-superops.js';
import { Op, type OperandKind } from '../isa/spec.js';
import { deriveSubSeed } from '../mutation/seed.js';
import { countSlotReads } from './superops.js';

/**
 * Build-time mining for dynamic superoperators (`M3.3a`).
 *
 * Sites are identified by `(blockId, original op index)` so pass B can replay
 * the same table after `removeOps` shifts the block. Single-use intermediate
 * registers consumed inside the window fold into handler-local temporaries
 * (and immediately-preceding trailing `MOV`s collapse into the producer's `dst`),
 * shrinking both bytecode width and `slots` traffic.
 */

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

const BINARY_SUPEROPS: readonly BinarySuperop[] = [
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
];

const BINARY_SET: ReadonlySet<string> = new Set(BINARY_SUPEROPS);

export interface DynamicSuperopPlan {
  /** Specs in program order, for `VmProgram.superops`. */
  readonly superops: readonly DynamicSuperopSpec[];
  /** Per-function sites keyed by block id, in original op indices. */
  readonly sites: ReadonlyMap<number, DynamicSuperopSites>;
  /** Cached slot-read counts reused by node assembly. */
  readonly reads: ReadonlyMap<number, ReadonlyMap<number, number>>;
}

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

interface Draft {
  readonly blockId: number;
  readonly start: number;
  readonly length: number;
  readonly sourceOps: readonly number[];
  readonly key: string;
  readonly words: readonly number[];
}

interface FunctionDraft {
  readonly drafts: readonly Draft[];
  readonly layouts: ReadonlyMap<string, Pick<FoldedLayout, 'operands' | 'steps'>>;
  readonly reads: ReadonlyMap<number, number>;
}

export function buildDynamicSuperopPlan(
  functions: readonly FunctionIR[],
  seed: number,
): DynamicSuperopPlan {
  const perFunction = new Map<number, FunctionDraft>();
  const reads = new Map<number, ReadonlyMap<number, number>>();
  const counts = new Map<string, number>();
  const layouts = new Map<string, Pick<FoldedLayout, 'operands' | 'steps'>>();

  for (const fn of functions) {
    const draft = mineFunction(fn);
    if (draft.drafts.length === 0) continue;
    perFunction.set(fn.id, draft);
    reads.set(fn.id, draft.reads);
    for (const [key, layout] of draft.layouts) {
      layouts.set(key, layout);
    }
    for (const entry of draft.drafts) {
      counts.set(entry.key, (counts.get(entry.key) ?? 0) + 1);
    }
  }
  if (layouts.size === 0) return { sites: new Map(), superops: [], reads };

  const ranked = [...layouts.keys()]
    .sort((left, right) => {
      const byCount = (counts.get(right) ?? 0) - (counts.get(left) ?? 0);
      if (byCount !== 0) return byCount;
      return deriveSubSeed(seed, `dyn:${left}`) - deriveSubSeed(seed, `dyn:${right}`);
    })
    .slice(0, MAX_DYNAMIC_SUPEROPS);

  const specs: DynamicSuperopSpec[] = ranked.map((key, index) => {
    const layout = layouts.get(key)!;
    return {
      id: DYNAMIC_SUPEROP_BASE + index,
      operands: layout.operands,
      steps: layout.steps,
    };
  });
  const specByKey = new Map<string, DynamicSuperopSpec>();
  ranked.forEach((key, index) => specByKey.set(key, specs[index]!));

  const sites = new Map<number, DynamicSuperopSites>();
  for (const [fnId, draft] of perFunction) {
    const byBlock = new Map<number, DynamicSuperopSite[]>();
    for (const entry of draft.drafts) {
      const spec = specByKey.get(entry.key);
      if (spec === undefined) continue;
      let list = byBlock.get(entry.blockId);
      if (list === undefined) {
        list = [];
        byBlock.set(entry.blockId, list);
      }
      list.push({
        start: entry.start,
        length: entry.length,
        sourceOps: entry.sourceOps,
        spec,
        words: entry.words,
      });
    }
    if (byBlock.size > 0) sites.set(fnId, byBlock);
  }

  return { sites, superops: specs, reads };
}

function mineFunction(fn: FunctionIR): FunctionDraft {
  if (!fn.blocks.some((block) => block.isHotLoop === true)) {
    return { drafts: [], layouts: new Map(), reads: new Map() };
  }
  const reads = countSlotReads(fn);
  const drafts: Draft[] = [];
  const layouts = new Map<string, Pick<FoldedLayout, 'operands' | 'steps'>>();

  for (const block of fn.blocks) {
    if (block.isHotLoop !== true) continue;
    const ops = block.ops;
    if (ops.length < 2) continue;
    const reserved = reservedTail(block);
    const limit = ops.length - reserved;
    let index = 0;
    while (index < limit) {
      let length = 0;
      if (index + 3 <= limit && validWindow(ops, index, 3, reads)) length = 3;
      else if (index + 2 <= limit && validWindow(ops, index, 2, reads)) length = 2;
      if (length === 0) {
        index += 1;
        continue;
      }
      const parsed: ParsedStep[] = [];
      for (let offset = 0; offset < length; offset++) {
        const step = parseStep(ops[index + offset]!);
        if (step === undefined) break;
        parsed.push(step);
      }
      if (parsed.length !== length) {
        index += 1;
        continue;
      }
      const folded = foldWindow(parsed, reads);
      const sourceOps = parsed.map((step) => Op[step.name]);
      layouts.set(folded.key, { operands: folded.operands, steps: folded.steps });
      drafts.push({
        blockId: block.id,
        start: index,
        length,
        sourceOps,
        key: folded.key,
        words: folded.words,
      });
      index += length;
    }
  }

  return { drafts, layouts, reads };
}

/** Static tail fusion reserves the last ops of a block before its terminator. */
function reservedTail(block: BasicBlock): number {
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

/**
 * Folds single-use intermediate registers that are consumed solely inside this
 * window into local temporaries, and collapses a trailing `MOV` directly into
 * its immediately-preceding temp producer.
 */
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
  const key = layoutKey(operands, compacted);
  return { operands, steps: compacted, words, key };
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
