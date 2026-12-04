import { createSeededPrng } from '../../mutation/prng.js';
import { copySlotFile } from '../slots.js';
import type { SlotFile } from '../types.js';
import type { ChaosRunResult } from './index.js';

/**
 * Engine 3: `CombinatorSpine` (`docs/IR.md` §4.16, `D29`).
 *
 * Variable-free `SKI+C/B` binary-application graph reducer on a pre-allocated
 * `Int32Array` heap (`MAX_HEAP_NODES = 2048`) and spine stack (`MAX_SPINE = 512`):
 *
 * - Heap entries `>= 0` are `APP(H[2*id], H[2*id+1])` pointers.
 * - Negative values are combinators (`-1: I`, `-2: K`, `-3: S`, `-4: B`, `-5: C`,
 *   `-6: HALT`) or continuation-passing delta atoms (`<= -16`, arity 1):
 *   `Δ(0, i, j)` swaps `o[i]`/`o[j]`, `Δ(1, i, j)` mixes into the route hash.
 *
 * Every combinator reduction is value-independent, so `combinatorSpineHash`
 * evaluates the exact same graph without reading slot values, keeping ticket
 * solving exact and the emitted arm free of per-step allocations.
 */

export const MAX_HEAP_NODES = 2048;
export const MAX_SPINE = 512;
export const MAX_REDUCTION_STEPS = 4096;

const CHAOS_SEED = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

const TOK_I = 0;
const TOK_K = 1;
const TOK_S = 2;
const TOK_B = 3;
const TOK_C = 4;
const TOK_HALT = 5;
const TOK_SWAP = 6;
const TOK_MIX = 7;
const TOK_APP = 8;

const ATOM_I = -1;
const ATOM_K = -2;
const ATOM_S = -3;
const ATOM_B = -4;
const ATOM_C = -5;
const ATOM_HALT = -6;

// Pre-allocated scratch buffers (zero per-call allocation; synchronous & non-reentrant).
const HEAP = new Int32Array(MAX_HEAP_NODES * 2);
const SPINE = new Int32Array(MAX_SPINE);

export interface SpineReductionResult {
  readonly hash: number;
  readonly steps: number;
  readonly halted: boolean;
  readonly heapUsed: number;
}

function swapAt(out: SlotFile, a: number, b: number): void {
  if (a === b || a < 0 || b < 0 || a >= out.length || b >= out.length) return;
  const value = out[a]!;
  out[a] = out[b]!;
  out[b] = value;
}

/**
 * Builds the binary-application graph from postfix tokens in `prog[2..]` and
 * reduces the spine on the pre-allocated `Int32Array` heap. Never throws on
 * truncated or tampered programs.
 */
export function reduceCombinatorGraph(
  prog: Uint8Array,
  out?: SlotFile,
  maxSteps?: number,
): SpineReductionResult {
  let hp = 0;
  let sp = 0;
  let pc = 2;
  while (pc < prog.length) {
    const tok = prog[pc++]!;
    if (tok <= TOK_HALT) {
      if (sp < MAX_SPINE) SPINE[sp++] = -(tok + 1);
    } else if (tok === TOK_SWAP || tok === TOK_MIX) {
      if (pc + 2 > prog.length) break;
      const i = prog[pc++]!;
      const j = prog[pc++]!;
      if (sp < MAX_SPINE) SPINE[sp++] = -(16 + (((tok - TOK_SWAP) << 16) | (i << 8) | j));
    } else if (tok === TOK_APP) {
      if (sp < 2 || hp >= MAX_HEAP_NODES) break;
      const arg = SPINE[--sp]!;
      const fn = SPINE[--sp]!;
      const id = hp++;
      HEAP[id << 1] = fn;
      HEAP[(id << 1) | 1] = arg;
      SPINE[sp++] = id;
    } else {
      break;
    }
  }
  if (sp === 0) {
    return { hash: CHAOS_SEED, steps: 0, halted: false, heapUsed: hp };
  }

  let cur = SPINE[sp - 1]!;
  sp = 0;
  const declared = prog.length < 2 ? 0 : prog[0]! | (prog[1]! << 8);
  const limit = Math.min(maxSteps ?? declared, MAX_REDUCTION_STEPS);
  let hash = CHAOS_SEED;
  let steps = 0;
  let halted = false;

  while (steps < limit) {
    while (cur >= 0 && cur < hp && sp < MAX_SPINE) {
      SPINE[sp++] = cur;
      cur = HEAP[cur << 1]!;
    }
    if (cur === ATOM_HALT) {
      halted = true;
      break;
    }
    if (cur >= 0) break;

    steps++;
    hash = Math.imul((hash ^ (((-cur) << 12) ^ steps)) >>> 0, FNV_PRIME) >>> 0;

    if (cur === ATOM_I) {
      if (sp < 1) break;
      cur = HEAP[(SPINE[--sp]! << 1) | 1]!;
    } else if (cur === ATOM_K) {
      if (sp < 2) break;
      const x = HEAP[(SPINE[sp - 1]! << 1) | 1]!;
      sp -= 2;
      cur = x;
    } else if (cur === ATOM_S) {
      if (sp < 3 || hp + 2 > MAX_HEAP_NODES) break;
      const f = HEAP[(SPINE[sp - 1]! << 1) | 1]!;
      const g = HEAP[(SPINE[sp - 2]! << 1) | 1]!;
      const rootApp = SPINE[sp - 3]!;
      const x = HEAP[(rootApp << 1) | 1]!;
      const n1 = hp++;
      const n2 = hp++;
      HEAP[n1 << 1] = f;
      HEAP[(n1 << 1) | 1] = x;
      HEAP[n2 << 1] = g;
      HEAP[(n2 << 1) | 1] = x;
      HEAP[rootApp << 1] = n1;
      HEAP[(rootApp << 1) | 1] = n2;
      sp -= 3;
      cur = rootApp;
    } else if (cur === ATOM_B) {
      if (sp < 3 || hp + 1 > MAX_HEAP_NODES) break;
      const f = HEAP[(SPINE[sp - 1]! << 1) | 1]!;
      const g = HEAP[(SPINE[sp - 2]! << 1) | 1]!;
      const rootApp = SPINE[sp - 3]!;
      const x = HEAP[(rootApp << 1) | 1]!;
      const n1 = hp++;
      HEAP[n1 << 1] = g;
      HEAP[(n1 << 1) | 1] = x;
      HEAP[rootApp << 1] = f;
      HEAP[(rootApp << 1) | 1] = n1;
      sp -= 3;
      cur = rootApp;
    } else if (cur === ATOM_C) {
      if (sp < 3 || hp + 1 > MAX_HEAP_NODES) break;
      const f = HEAP[(SPINE[sp - 1]! << 1) | 1]!;
      const g = HEAP[(SPINE[sp - 2]! << 1) | 1]!;
      const rootApp = SPINE[sp - 3]!;
      const x = HEAP[(rootApp << 1) | 1]!;
      const n1 = hp++;
      HEAP[n1 << 1] = f;
      HEAP[(n1 << 1) | 1] = x;
      HEAP[rootApp << 1] = n1;
      HEAP[(rootApp << 1) | 1] = g;
      sp -= 3;
      cur = rootApp;
    } else if (cur <= -16) {
      if (sp < 1) break;
      const payload = -cur - 16;
      const op = payload >>> 16;
      const i = (payload >>> 8) & 255;
      const j = payload & 255;
      if (op === 0 && out !== undefined) swapAt(out, i, j);
      cur = HEAP[(SPINE[--sp]! << 1) | 1]!;
    } else {
      break;
    }
  }

  if (!halted && cur === ATOM_HALT) halted = true;
  return { hash, steps, halted, heapUsed: hp };
}

/** Runs the compiled SKI+C/B spine; never throws on truncated or tampered programs. */
export function runCombinatorSpine(
  slots: SlotFile,
  s0: number,
  prog: Uint8Array,
): ChaosRunResult {
  const out = copySlotFile(slots);
  const { hash } = reduceCombinatorGraph(prog, out);
  return { slots: out, out32: (hash ^ s0) >>> 0 };
}

/** Build-time route hash; reduces the graph without touching slot values. */
export function combinatorSpineHash(prog: Uint8Array): number {
  return reduceCombinatorGraph(prog).hash;
}

interface SwapStep {
  readonly op: 0 | 1;
  readonly i: number;
  readonly j: number;
}

function decomposeTranspositions(slotCount: number, order: readonly number[]): SwapStep[] {
  const cur = Array.from({ length: slotCount }, (_, idx) => idx);
  const pos = Array.from({ length: slotCount }, (_, idx) => idx);
  const swaps: SwapStep[] = [];
  for (let w = 0; w < slotCount; w++) {
    const want = order[w]!;
    const at = pos[want]!;
    if (at === w) continue;
    const other = cur[w]!;
    cur[w] = want;
    cur[at] = other;
    pos[want] = w;
    pos[other] = at;
    swaps.push({ op: 0, i: w, j: at });
  }
  return swaps;
}

function emitDelta(tokens: number[], step: SwapStep): void {
  tokens.push(step.op === 0 ? TOK_SWAP : TOK_MIX, step.i & 255, step.j & 255);
}

/** Emits a decoy combinator term discarded by `K` (never evaluated, adds structural diversity). */
function emitDecoy(tokens: number[], prng: ReturnType<typeof createSeededPrng>, slotCount: number): void {
  const a = prng.nextInt(Math.max(1, slotCount)) & 255;
  const b = prng.nextInt(Math.max(1, slotCount)) & 255;
  if ((prng.nextU32() & 1) === 0) {
    // (C Δ_mix) I
    tokens.push(TOK_C, TOK_MIX, a, b, TOK_APP, TOK_I, TOK_APP);
  } else {
    // (B I) Δ_mix
    tokens.push(TOK_B, TOK_I, TOK_APP, TOK_MIX, a, b, TOK_APP);
  }
}

/**
 * Compiles a permutation `order` into a variable-free `SKI+C/B` combinator
 * graph in postfix token form (`prog[0..1]` stores the exact reduction step
 * cap; `prog[2..]` stores graph-builder tokens).
 */
export function encodeCombinatorSpine(
  slotCount: number,
  order: readonly number[],
  seed: number,
): Uint8Array {
  const prng = createSeededPrng(seed ^ 0x4f1bbcdc);
  const steps = decomposeTranspositions(slotCount, order);
  if (steps.length === 0) {
    // Identity route: emit a small seed-polymorphic mix delta wrapped in SKI.
    const i = prng.nextInt(Math.max(1, slotCount)) & 255;
    const j = prng.nextInt(Math.max(1, slotCount)) & 255;
    steps.push({ op: 1, i, j });
  }
  return encodeBalancedGraph(steps, prng, slotCount);
}

/**
 * Composes `[steps[0], ..., steps[m-1]]` into a balanced binary-split `SKI+C/B`
 * graph applied to `HALT`. Build stack depth stays `O(log N)` (<= 16 even at
 * `N = 256`) and reduction runs strictly `steps[0] -> ... -> steps[m-1] -> HALT`.
 */
function encodeBalancedGraph(
  steps: readonly SwapStep[],
  prng: ReturnType<typeof createSeededPrng>,
  slotCount: number,
): Uint8Array {
  // Build in small chunks (max chunk size 8) combined via B/C/S/K/I so build
  // stack depth stays <= 32 even when steps.length === 255!
  const tokens: number[] = [];

  const emitChunk = (start: number, end: number, richBudget: { left: number }): void => {
    const len = end - start;
    if (len === 1) {
      const step = steps[start]!;
      const mode = richBudget.left > 0 ? prng.nextInt(4) : 0;
      if (mode === 0) {
        emitDelta(tokens, step);
      } else if (mode === 1) {
        // (S K K) Δ  ->  Δ
        richBudget.left--;
        tokens.push(TOK_S, TOK_K, TOK_APP, TOK_K, TOK_APP);
        emitDelta(tokens, step);
        tokens.push(TOK_APP);
      } else if (mode === 2) {
        // (K Δ) decoy  ->  Δ
        richBudget.left--;
        tokens.push(TOK_K);
        emitDelta(tokens, step);
        tokens.push(TOK_APP);
        emitDecoy(tokens, prng, slotCount);
        tokens.push(TOK_APP);
      } else {
        // (S (K Δ)) I  ->  λx. Δ (I x)
        richBudget.left--;
        tokens.push(TOK_S, TOK_K);
        emitDelta(tokens, step);
        tokens.push(TOK_APP, TOK_APP, TOK_I, TOK_APP);
      }
      return;
    }
    // Balanced binary split: build stack depth is O(log N) (<= 9 for N = 256)!
    const mid = start + (len >>> 1);
    const combineMode = richBudget.left > 0 ? prng.nextInt(4) : 0;
    if (combineMode === 0) {
      // (B left) right  =>  λx. left (right x)
      tokens.push(TOK_B);
      emitChunk(start, mid, richBudget);
      tokens.push(TOK_APP);
      emitChunk(mid, end, richBudget);
      tokens.push(TOK_APP);
    } else if (combineMode === 1) {
      // ((C B) right) left  =>  (B left) right  =>  λx. left (right x)
      richBudget.left--;
      tokens.push(TOK_C, TOK_B, TOK_APP);
      emitChunk(mid, end, richBudget);
      tokens.push(TOK_APP);
      emitChunk(start, mid, richBudget);
      tokens.push(TOK_APP);
    } else if (combineMode === 2) {
      // (B (I left)) right  =>  λx. (I left) (right x)
      richBudget.left--;
      tokens.push(TOK_B, TOK_I);
      emitChunk(start, mid, richBudget);
      tokens.push(TOK_APP, TOK_APP);
      emitChunk(mid, end, richBudget);
      tokens.push(TOK_APP);
    } else {
      // (B ((K left) decoy)) right  =>  λx. left (right x)
      richBudget.left--;
      tokens.push(TOK_B, TOK_K);
      emitChunk(start, mid, richBudget);
      tokens.push(TOK_APP);
      emitDecoy(tokens, prng, slotCount);
      tokens.push(TOK_APP, TOK_APP);
      emitChunk(mid, end, richBudget);
      tokens.push(TOK_APP);
    }
  };

  // Single-step identity also gets at least one rich combinator wrapper.
  const richBudget = { left: steps.length === 1 ? 2 : 32 };
  if (steps.length === 1) {
    // Always wrap single step with a real combinator so even identity runs SKI.
    const mode = prng.nextInt(3);
    if (mode === 0) {
      tokens.push(TOK_S, TOK_K, TOK_APP, TOK_K, TOK_APP);
      emitDelta(tokens, steps[0]!);
      tokens.push(TOK_APP);
    } else if (mode === 1) {
      tokens.push(TOK_S, TOK_K);
      emitDelta(tokens, steps[0]!);
      tokens.push(TOK_APP, TOK_APP, TOK_I, TOK_APP);
    } else {
      tokens.push(TOK_C, TOK_B, TOK_APP, TOK_I, TOK_APP);
      emitDelta(tokens, steps[0]!);
      tokens.push(TOK_APP);
    }
  } else {
    emitChunk(0, steps.length, richBudget);
  }
  // Apply the composed graph to HALT.
  tokens.push(TOK_HALT, TOK_APP);

  const prog = new Uint8Array(2 + tokens.length);
  prog[0] = MAX_REDUCTION_STEPS & 255;
  prog[1] = (MAX_REDUCTION_STEPS >>> 8) & 255;
  prog.set(tokens, 2);

  const check = reduceCombinatorGraph(prog, undefined, MAX_REDUCTION_STEPS);
  if (!check.halted || check.steps > MAX_REDUCTION_STEPS) {
    throw new Error(
      `CombinatorSpine synthesis did not halt within ${String(MAX_REDUCTION_STEPS)} steps`,
    );
  }
  prog[0] = check.steps & 255;
  prog[1] = (check.steps >>> 8) & 255;
  return prog;
}
