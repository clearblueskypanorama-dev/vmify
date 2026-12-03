import { copySlotFile } from '../slots.js';
import type { SlotFile } from '../types.js';
import type { ChaosRunResult } from './index.js';
import {
  encodeSpineProgram,
  encodeSpineSteps,
  MAX_REDUCTION_STEPS,
  resolveSpineStepCount,
  SPINE_TAG_B,
  SPINE_TAG_C,
  SPINE_TAG_S,
  spineStepMix,
} from './spine.js';

export { MAX_REDUCTION_STEPS };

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

const CHAOS_SEED = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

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
  const count = resolveSpineStepCount(prog);
  let hash = CHAOS_SEED;
  let pc = 2;
  for (let step = 0; step < count && pc < prog.length; step++) {
    const tag = prog[pc++]!;
    let i = 0;
    let j = 0;
    if (tag < 4) i = prog[pc++]! | 0;
    if (tag === SPINE_TAG_S) j = prog[pc++]! | 0;
    hash = Math.imul((hash ^ spineStepMix(step, tag, i, j)) >>> 0, FNV_PRIME) >>> 0;
    if (tag === SPINE_TAG_C) swapAt(out, i, i + 1);
    else if (tag === SPINE_TAG_B) swapAt(out, i, i + 2);
    else if (tag === SPINE_TAG_S) swapAt(out, i, j);
  }
  return { slots: out, out32: (hash ^ s0) >>> 0 };
}

/** Build-time route hash; parses the program without touching slot values. */
export function combinatorSpineHash(prog: Uint8Array): number {
  const count = resolveSpineStepCount(prog);
  let hash = CHAOS_SEED;
  let pc = 2;
  for (let step = 0; step < count && pc < prog.length; step++) {
    const tag = prog[pc++]!;
    let i = 0;
    let j = 0;
    if (tag < 4) i = prog[pc++]! | 0;
    if (tag === SPINE_TAG_S) j = prog[pc++]! | 0;
    hash = Math.imul((hash ^ spineStepMix(step, tag, i, j)) >>> 0, FNV_PRIME) >>> 0;
  }
  return hash;
}

export function encodeCombinatorSpine(
  slotCount: number,
  order: readonly number[],
  seed: number,
): Uint8Array {
  return encodeSpineProgram(encodeSpineSteps(slotCount, order, seed));
}
