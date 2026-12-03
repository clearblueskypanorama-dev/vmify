import { copySlotFile } from '../slots.js';
import type { SlotFile } from '../types.js';
import type { ChaosRunResult } from './index.js';

/**
 * Engine 3: `CombinatorSpine` (`docs/IR.md` §4.16, `D29`).
 *
 * The program is a spine of transposition steps over the slot vector, encoded
 * as combinators that are self-inverse or semantically neutral:
 *
 * - `C` swaps `i`/`i+1` (the commutator acting on adjacent arguments).
 * - `B` swaps `i`/`i+2` (a composed pair).
 * - `S` swaps `i`/`j` (arbitrary argument exchange).
 * - `K` and `I` are identity steps that only feed the hash.
 *
 * Every step is value-independent, so the route hash is computed at build time
 * without executing the swaps. That keeps ticket solving exact and the hot
 * loop free of per-step allocation.
 */

export const MAX_REDUCTION_STEPS = 0xffff;

const CHAOS_SEED = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

const TAG_C = 0;
const TAG_B = 1;
const TAG_S = 2;
const TAG_K = 3;
const TAG_I = 4;

interface CombinatorStep {
  readonly tag: number;
  readonly i: number;
  readonly j: number;
}

function stepMix(step: number, tag: number, i: number, j: number): number {
  return (((tag << 24) | (i << 16) | (j << 8) | (step & 255)) >>> 0);
}

function resolveCount(prog: Uint8Array): number {
  if (prog.length < 2) return 0;
  return Math.min(prog[0]! | (prog[1]! << 8), MAX_REDUCTION_STEPS);
}

function swapAt(out: SlotFile, a: number, b: number): void {
  if (a === b || a < 0 || b < 0 || a >= out.length || b >= out.length) return;
  const value = out[a]!;
  out[a] = out[b]!;
  out[b] = value;
}

/** Runs the compiled spine; never throws on truncated or tampered programs. */
export function runCombinatorSpine(
  slots: SlotFile,
  s0: number,
  prog: Uint8Array,
): ChaosRunResult {
  const out = copySlotFile(slots);
  const count = resolveCount(prog);
  let hash = CHAOS_SEED;
  let pc = 2;
  for (let step = 0; step < count && pc < prog.length; step++) {
    const tag = prog[pc++]!;
    let i = 0;
    let j = 0;
    if (tag < 4) i = prog[pc++]! | 0;
    if (tag === TAG_S) j = prog[pc++]! | 0;
    hash = Math.imul((hash ^ stepMix(step, tag, i, j)) >>> 0, FNV_PRIME) >>> 0;
    if (tag === TAG_C) swapAt(out, i, i + 1);
    else if (tag === TAG_B) swapAt(out, i, i + 2);
    else if (tag === TAG_S) swapAt(out, i, j);
  }
  return { slots: out, out32: (hash ^ s0) >>> 0 };
}

/** Build-time route hash; parses the program without touching slot values. */
export function combinatorSpineHash(prog: Uint8Array): number {
  const count = resolveCount(prog);
  let hash = CHAOS_SEED;
  let pc = 2;
  for (let step = 0; step < count && pc < prog.length; step++) {
    const tag = prog[pc++]!;
    let i = 0;
    let j = 0;
    if (tag < 4) i = prog[pc++]! | 0;
    if (tag === TAG_S) j = prog[pc++]! | 0;
    hash = Math.imul((hash ^ stepMix(step, tag, i, j)) >>> 0, FNV_PRIME) >>> 0;
  }
  return hash;
}

function nextRandom(state: number): number {
  let x = state >>> 0 || 0x6d2b79f5;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  return x >>> 0;
}

/**
 * Encodes `order` (`out[w] = in[order[w]]`) as adjacent transpositions, then
 * interleaves seeded decoys. Decoys are either identity steps or duplicated
 * self-inverse swaps, so they never change the final layout.
 */
export function encodeCombinatorSpine(
  slotCount: number,
  order: readonly number[],
  seed: number,
): Uint8Array {
  const current = Array.from({ length: slotCount }, (_, index) => index);
  const base: CombinatorStep[] = [];
  for (let target = 0; target < slotCount; target++) {
    const wanted = order[target] ?? target;
    let position = target;
    while (position < slotCount && current[position] !== wanted) position++;
    if (position >= slotCount) continue;
    while (position > target) {
      const previous = current[position - 1]!;
      current[position - 1] = current[position]!;
      current[position] = previous;
      base.push({ tag: TAG_C, i: position - 1, j: 0 });
      position--;
    }
  }

  const steps: CombinatorStep[] = [];
  let state = nextRandom(seed ^ 0x2f6e2b1);
  for (const step of base) {
    state = nextRandom(state);
    if ((state & 3) === 0 && steps.length + 3 <= MAX_REDUCTION_STEPS) {
      steps.push(...decoySteps(state, slotCount));
    }
    steps.push(step);
  }
  if (steps.length < MAX_REDUCTION_STEPS) {
    state = nextRandom(state);
    if ((state & 7) === 0) steps.push({ tag: TAG_I, i: 0, j: 0 });
  }

  let length = 2;
  for (const step of steps) {
    length += 1 + (step.tag < 4 ? 1 : 0) + (step.tag === TAG_S ? 1 : 0);
  }
  const prog = new Uint8Array(length);
  prog[0] = steps.length & 255;
  prog[1] = (steps.length >>> 8) & 255;
  let pc = 2;
  for (const step of steps) {
    prog[pc++] = step.tag & 255;
    if (step.tag < 4) prog[pc++] = step.i & 255;
    if (step.tag === TAG_S) prog[pc++] = step.j & 255;
  }
  return prog;
}

function decoySteps(state: number, slotCount: number): CombinatorStep[] {
  if (slotCount < 2) return [{ tag: TAG_I, i: 0, j: 0 }];
  const a = (state >>> 8) % slotCount;
  const b = (state >>> 16) % slotCount;
  switch (state % 5) {
    case 0:
      return [{ tag: TAG_I, i: 0, j: 0 }];
    case 1:
      return [{ tag: TAG_K, i: a, j: 0 }];
    case 2:
      return a + 1 < slotCount
        ? [
            { tag: TAG_C, i: a, j: 0 },
            { tag: TAG_C, i: a, j: 0 },
          ]
        : [{ tag: TAG_I, i: 0, j: 0 }];
    case 3:
      return a + 2 < slotCount
        ? [
            { tag: TAG_B, i: a, j: 0 },
            { tag: TAG_B, i: a, j: 0 },
          ]
        : [{ tag: TAG_I, i: 0, j: 0 }];
    default:
      return a !== b
        ? [
            { tag: TAG_S, i: a, j: b },
            { tag: TAG_S, i: a, j: b },
          ]
        : [{ tag: TAG_I, i: 0, j: 0 }];
  }
}
