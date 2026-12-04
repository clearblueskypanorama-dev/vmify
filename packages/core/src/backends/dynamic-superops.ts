import type { BasicBlock, FunctionIR, IrOp } from '../ir/types.js';
import {
  DYNAMIC_SUPEROP_BASE,
  MAX_DYNAMIC_SUPEROPS,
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
 * the same table after `removeOps` shifts the block. Ids are assigned once for
 * the whole module; identical op chains share one spec.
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

interface Draft {
  readonly blockId: number;
  readonly start: number;
  readonly length: number;
  readonly chain: string;
  readonly ops: readonly AllowedOp[];
  readonly words: readonly number[];
}

interface FunctionDraft {
  readonly drafts: readonly Draft[];
  readonly chains: ReadonlyMap<string, readonly AllowedOp[]>;
  readonly reads: ReadonlyMap<number, number>;
}

export function buildDynamicSuperopPlan(
  functions: readonly FunctionIR[],
  seed: number,
): DynamicSuperopPlan {
  const perFunction = new Map<number, FunctionDraft>();
  const reads = new Map<number, ReadonlyMap<number, number>>();
  const counts = new Map<string, number>();
  const chains = new Map<string, readonly AllowedOp[]>();

  for (const fn of functions) {
    const draft = mineFunction(fn);
    if (draft.drafts.length === 0) continue;
    perFunction.set(fn.id, draft);
    reads.set(fn.id, draft.reads);
    for (const [chain, ops] of draft.chains) {
      chains.set(chain, ops);
    }
    for (const entry of draft.drafts) {
      counts.set(entry.chain, (counts.get(entry.chain) ?? 0) + 1);
    }
  }
  if (chains.size === 0) return { sites: new Map(), superops: [], reads };

  const ranked = [...chains.keys()]
    .sort((left, right) => {
      const byCount = (counts.get(right) ?? 0) - (counts.get(left) ?? 0);
      if (byCount !== 0) return byCount;
      return deriveSubSeed(seed, `dyn:${left}`) - deriveSubSeed(seed, `dyn:${right}`);
    })
    .slice(0, MAX_DYNAMIC_SUPEROPS);

  const specs: DynamicSuperopSpec[] = ranked.map((chain, index) => {
    const layout = layoutOf(chains.get(chain)!);
    return {
      id: DYNAMIC_SUPEROP_BASE + index,
      operands: layout.operands,
      steps: layout.steps,
    };
  });
  const specByChain = new Map<string, DynamicSuperopSpec>();
  ranked.forEach((chain, index) => specByChain.set(chain, specs[index]!));

  const sites = new Map<number, DynamicSuperopSites>();
  for (const [fnId, draft] of perFunction) {
    const byBlock = new Map<number, DynamicSuperopSite[]>();
    for (const entry of draft.drafts) {
      const spec = specByChain.get(entry.chain);
      if (spec === undefined) continue;
      let list = byBlock.get(entry.blockId);
      if (list === undefined) {
        list = [];
        byBlock.set(entry.blockId, list);
      }
      list.push({ start: entry.start, length: entry.length, spec, words: entry.words });
    }
    if (byBlock.size > 0) sites.set(fnId, byBlock);
  }

  return { sites, superops: specs, reads };
}

function mineFunction(fn: FunctionIR): FunctionDraft {
  if (!fn.blocks.some((block) => block.isHotLoop === true)) {
    return { drafts: [], chains: new Map(), reads: new Map() };
  }
  const reads = countSlotReads(fn);
  const drafts: Draft[] = [];
  const chains = new Map<string, readonly AllowedOp[]>();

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
      const window = ops.slice(index, index + length);
      const allowed: AllowedOp[] = [];
      const words: number[] = [];
      for (const op of window) {
        const step = allowedOp(op);
        if (step === undefined) break;
        allowed.push(step.name);
        words.push(...step.words);
      }
      if (allowed.length !== length) {
        index += 1;
        continue;
      }
      const chain = allowed.join('+');
      chains.set(chain, allowed);
      drafts.push({ blockId: block.id, start: index, length, chain, ops: allowed, words });
      index += length;
    }
  }

  return { drafts, chains, reads };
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
    if (op === undefined || allowedOp(op) === undefined) return false;
    if (offset >= length - 1) continue;
    const dst = 'dst' in op ? op.dst : undefined;
    if (dst === undefined) return false;
    if (reads.get(dst) !== 1) return false;
  }
  return true;
}

function allowedOp(op: IrOp): { name: AllowedOp; words: readonly number[] } | undefined {
  if (op.op === 'MOV') return { name: 'MOV', words: [op.dst, op.src] };
  if (!BINARY_SET.has(op.op)) return undefined;
  const binary = op as Extract<IrOp, { dst: number; a: number; b: number }>;
  return { name: op.op as BinarySuperop, words: [binary.dst, binary.a, binary.b] };
}

function layoutOf(ops: readonly AllowedOp[]): {
  operands: OperandKind[];
  steps: DynamicSuperopStep[];
} {
  const operands: OperandKind[] = [];
  const steps: DynamicSuperopStep[] = [];
  for (const op of ops) {
    const base = operands.length;
    if (op === 'MOV') {
      operands.push('W', 'R');
      steps.push({ op: Op.MOV, args: [base, base + 1] });
      continue;
    }
    operands.push('W', 'R', 'R');
    steps.push({ op: Op[op], args: [base, base + 1, base + 2] });
  }
  return { operands, steps };
}
