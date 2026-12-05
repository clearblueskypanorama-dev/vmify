import { copySlotFile } from '../slots.js';
import type { ChaosEngineId, HijackedEdgeOp, SlotFile } from '../types.js';
import {
  combinatorSpineHash,
  encodeCombinatorSpine,
  runCombinatorSpine,
} from './combinator.js';
import {
  encodeInvertibleDag,
  invertibleDagHash,
  invertibleDagMask,
  runInvertibleDag,
} from './invertible.js';

export { copySlotFile };

/**
 * Chaos Canopy v1 engines (`docs/IR.md` §4.12).
 *
 * One module owns both directions: `runChaosHop` is called by `runVm` and the
 * emitter parity fixtures, while `synthesizeChaosHop` lets the compiler build a
 * `prog`/`ticket` pair for a target route. Keeping them together is what makes
 * the inverse contract testable instead of a second, drifting implementation.
 */

export const CHAOS_SEED = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const SALT_PRIME = 0x9e3779b1;
const SALT_XOR = 0xa5a5;

export const CHAOS_MAX_SLOTS: Readonly<Record<ChaosEngineId, number>> = {
  0: 128,
  1: 361,
  2: 256,
  3: 256,
  4: 256,
};

/** Fallback order; a hop only ever moves forward through this chain. */
export const CHAOS_FALLBACK: readonly ChaosEngineId[] = [2, 0, 1];

const MAP_FOR_EACH = Map.prototype.forEach as (
  this: Map<number, number>,
  callback: (value: number, key: number) => void,
) => void;
const MAP_DELETE = Map.prototype.delete as (this: Map<number, number>, key: number) => boolean;
const MAP_SET = Map.prototype.set as (
  this: Map<number, number>,
  key: number,
  value: number,
) => Map<number, number>;

const QUEUE_CAPTURED =
  typeof Map === 'function' &&
  typeof MAP_FOR_EACH === 'function' &&
  typeof MAP_DELETE === 'function' &&
  typeof MAP_SET === 'function';

export interface ChaosRunResult {
  readonly slots: SlotFile;
  readonly out32: number;
  /** 2-lane key output (`V2-8c`); present when the hop carries a root key. */
  readonly key32?: number;
}

export interface ChaosSynthesis {
  readonly prog: Uint8Array;
  readonly ticket: number;
}

export function chaosEngineSupported(engine: ChaosEngineId, slotCount: number): boolean {
  if (!Number.isInteger(slotCount) || slotCount < 1) return false;
  if (slotCount > CHAOS_MAX_SLOTS[engine]) return false;
  return engine !== 1 || QUEUE_CAPTURED;
}

export function nextChaosEngine(engine: ChaosEngineId): ChaosEngineId | undefined {
  if (engine === 3 || engine === 4) return 0;
  return CHAOS_FALLBACK[CHAOS_FALLBACK.indexOf(engine) + 1];
}

function deriveS0(ticket: number, salt: number): number {
  return (ticket ^ Math.imul(((salt ^ SALT_XOR) | 1) >>> 0, SALT_PRIME)) >>> 0;
}

function ticketFromS0(s0: number, salt: number): number {
  return (s0 ^ Math.imul(((salt ^ SALT_XOR) | 1) >>> 0, SALT_PRIME)) >>> 0;
}

function lanes(s0: number): number[] {
  return [(s0 >>> 24) & 255, (s0 >>> 16) & 255, (s0 >>> 8) & 255, s0 & 255];
}

function packLanes(c: readonly number[]): number {
  return (((c[0]! & 255) << 24) | ((c[1]! & 255) << 16) | ((c[2]! & 255) << 8) | (c[3]! & 255)) >>> 0;
}

// ---------------------------------------------------------------------------
// Engine 0: BraidQuandle-VM
// ---------------------------------------------------------------------------

function runBraid(slots: SlotFile, s0: number, prog: Uint8Array): ChaosRunResult {
  const out = copySlotFile(slots);
  const c = lanes(s0);
  for (let i = 0; i < prog.length; i++) {
    const o = (prog[i]! << 24) >> 24;
    const g = o >= 0 ? o : ~o;
    if (g + 1 < out.length) {
      const swap = out[g]!;
      out[g] = out[g + 1]!;
      out[g + 1] = swap;
    }
    const a = g & 3;
    const d = (g + 1) & 3;
    if (o >= 0) {
      c[a] = (3 * c[a]! - 2 * c[d]! + (g | 1)) & 255;
    } else {
      c[a] = (171 * (c[a]! + 2 * c[d]! - (g | 1))) & 255;
    }
  }
  return { slots: out, out32: packLanes(c) };
}

function inverseBraid(targetOut32: number, prog: Uint8Array): number {
  const c = lanes(targetOut32);
  for (let i = prog.length - 1; i >= 0; i--) {
    const o = (prog[i]! << 24) >> 24;
    const g = o >= 0 ? o : ~o;
    const a = g & 3;
    const d = (g + 1) & 3;
    if (o >= 0) {
      c[a] = (171 * (c[a]! + 2 * c[d]! - (g | 1))) & 255;
    } else {
      c[a] = (3 * c[a]! - 2 * c[d]! + (g | 1)) & 255;
    }
  }
  return packLanes(c);
}

// ---------------------------------------------------------------------------
// Engine 1: MapQueue-VM
// ---------------------------------------------------------------------------

function queueBit(prog: Uint8Array, step: number): number {
  return (prog[2 + (step >> 3)]! >>> (step & 7)) & 1;
}

/** `h` folds only `(k, step)`; it never reads `s0`, so the compiler can invert it. */
function queueMix(k: number, step: number): number {
  return ((k << 16) | (step & 0xffff)) >>> 0;
}

function runMapQueue(slots: SlotFile, s0: number, prog: Uint8Array): ChaosRunResult {
  const n = slots.length;
  const out = copySlotFile(slots);
  const bitCount = prog.length < 2 ? 0 : prog[0]! | (prog[1]! << 8);
  let h = CHAOS_SEED;
  let w = 0;
  let r = 0;

  if (QUEUE_CAPTURED) {
    const queue = new Map<number, number>();
    for (let i = 0; i < n; i++) MAP_SET.call(queue, i, i);
    let step = 0;
    // ECMA-262 §24.1.3.6 guarantees entries deleted and re-inserted during
    // `Map.prototype.forEach` are visited at the tail, turning one `forEach`
    // call into an O(N²) FIFO tag-system bounded by `bitCount`.
    MAP_FOR_EACH.call(queue, (_value, first) => {
      if (step >= bitCount || w >= n) return;
      h = Math.imul((h ^ queueMix(w, r)) >>> 0, FNV_PRIME) >>> 0;
      const bit = queueBit(prog, step++);
      MAP_DELETE.call(queue, first);
      if (bit === 1) {
        out[w++] = slots[first]!;
        r = 0;
      } else {
        MAP_SET.call(queue, first, first);
        r++;
      }
    });
  } else {
    const order: number[] = [];
    for (let i = 0; i < n; i++) order.push(i);
    let head = 0;
    for (let step = 0; step < bitCount && w < n; step++) {
      h = Math.imul((h ^ queueMix(w, r)) >>> 0, FNV_PRIME) >>> 0;
      const bit = queueBit(prog, step);
      if (head >= order.length) break;
      const first = order[head++]!;
      if (bit === 1) {
        out[w++] = slots[first]!;
        r = 0;
      } else {
        order.push(first);
        r++;
      }
    }
  }
  return { slots: out, out32: (h ^ s0) >>> 0 };
}

function mapQueueHash(slotCount: number, prog: Uint8Array): number {
  const bitCount = prog.length < 2 ? 0 : prog[0]! | (prog[1]! << 8);
  let h = CHAOS_SEED;
  let w = 0;
  let r = 0;
  for (let step = 0; step < bitCount && w < slotCount; step++) {
    h = Math.imul((h ^ queueMix(w, r)) >>> 0, FNV_PRIME) >>> 0;
    // The queue always holds one entry per not-yet-emitted slot, so a step
    // emits when the bit is 1 and requeues otherwise. That is all the hash
    // needs; it never inspects the slot values.
    if (queueBit(prog, step) === 1) {
      w++;
      r = 0;
    } else {
      r++;
    }
  }
  return h;
}

// ---------------------------------------------------------------------------
// Engine 2: GenPingPong-VM
// ---------------------------------------------------------------------------

function* pingPongSwap(buf: SlotFile, prog: Uint8Array): Generator<number, void, undefined> {
  const steps = prog.length >>> 1;
  for (let t = 0; t < steps; t++) {
    const i = prog[2 * t]!;
    const j = prog[2 * t + 1]!;
    if (i < buf.length && j < buf.length) {
      const swap = buf[i]!;
      buf[i] = buf[j]!;
      buf[j] = swap;
    }
    yield (((i << 8) | j) ^ t) >>> 0;
  }
}

function* pingPongHash(): Generator<number, number, number | undefined> {
  let h = CHAOS_SEED;
  for (;;) {
    const mix = yield h;
    if (mix === undefined) return h;
    h = Math.imul((h ^ (mix >>> 0)) >>> 0, FNV_PRIME) >>> 0;
  }
}

function pingPongHashOf(prog: Uint8Array): number {
  let h = CHAOS_SEED;
  const steps = prog.length >>> 1;
  for (let t = 0; t < steps; t++) {
    const mix = (((prog[2 * t]! << 8) | prog[2 * t + 1]!) ^ t) >>> 0;
    h = Math.imul((h ^ mix) >>> 0, FNV_PRIME) >>> 0;
  }
  return h;
}

function runPingPong(slots: SlotFile, s0: number, prog: Uint8Array): ChaosRunResult {
  const buf = copySlotFile(slots);
  const swaps = pingPongSwap(buf, prog);
  const hasher = pingPongHash();
  hasher.next();
  let h = CHAOS_SEED;
  for (let step = swaps.next(); !step.done; step = swaps.next()) {
    h = hasher.next(step.value as number).value >>> 0;
  }
  return { slots: buf, out32: (h ^ s0) >>> 0 };
}

// ---------------------------------------------------------------------------
// Forward / inverse entry points
// ---------------------------------------------------------------------------

export function runChaosEngine(
  engine: ChaosEngineId,
  slots: SlotFile,
  s0: number,
  prog: Uint8Array,
  plan?: unknown,
): ChaosRunResult {
  if (engine === 0) return runBraid(slots, s0, prog);
  if (engine === 1) return runMapQueue(slots, s0, prog);
  if (engine === 2) return runPingPong(slots, s0, prog);
  if (engine === 3) return runCombinatorSpine(slots, s0, prog);
  if (engine === 4) return runInvertibleDag(slots, s0, prog, plan);
  throw new RangeError(`chaos engine ${String(engine)} is not implemented`);
}

export function runChaosHop(
  engine: ChaosEngineId,
  slots: SlotFile,
  ticket: number,
  salt: number,
  prog: Uint8Array,
  plan?: unknown,
  key?: number,
): ChaosRunResult {
  const result = runChaosEngine(engine, slots, deriveS0(ticket, salt), prog, plan);
  return key === undefined
    ? result
    : { ...result, key32: (result.out32 ^ key) >>> 0 };
}

/**
 * `order[w]` is the source position whose value ends up at target position `w`
 * when slots move from layout `from` to layout `to`.
 */
export function layoutOrder(
  slotCount: number,
  from: readonly number[] | undefined,
  to: readonly number[] | undefined,
): number[] {
  const inverse = new Array<number>(slotCount);
  for (let logical = 0; logical < slotCount; logical++) {
    inverse[to === undefined ? logical : to[logical]!] = logical;
  }
  const order = new Array<number>(slotCount);
  for (let w = 0; w < slotCount; w++) {
    const logical = inverse[w]!;
    order[w] = from === undefined ? logical : from[logical]!;
  }
  return order;
}

function nextRandom(state: number): number {
  let x = state >>> 0 || 0x6d2b79f5;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  return x >>> 0;
}

function encodeBraid(slotCount: number, order: readonly number[], seed: number): Uint8Array {
  const current = Array.from({ length: slotCount }, (_, index) => index);
  const bytes: number[] = [];
  for (let w = 0; w < slotCount; w++) {
    let p = current.indexOf(order[w]!, w);
    while (p > w) {
      bytes.push(p - 1);
      const swap = current[p - 1]!;
      current[p - 1] = current[p]!;
      current[p] = swap;
      p--;
    }
  }
  if (slotCount >= 2) {
    let state = nextRandom(seed ^ 0xb7a1d3);
    if ((state & 3) === 0) {
      for (let i = 0; i + 2 < bytes.length; i++) {
        const a = bytes[i]!;
        if (bytes[i + 1] === a + 1 && bytes[i + 2] === a && a + 2 < slotCount) {
          bytes[i] = a + 1;
          bytes[i + 1] = a;
          bytes[i + 2] = a + 1;
          break;
        }
      }
    }
    // Mix positive (σ_g) and inverse (σ_g⁻¹ = ~g & 255) braid generators so
    // both quandle branches (3 and 171) stay active; slot swaps are identical.
    for (let i = 0; i < bytes.length; i++) {
      state = nextRandom(state);
      if ((state & 1) === 1) bytes[i] = ~bytes[i]! & 255;
    }
    // Both σ_g² and (σ_g⁻¹)² leave slots unchanged while shifting c[a] by
    // 4 mod 8 (zero fixed points on (Z/256)^4), so deleting the pair breaks
    // the route instead of merely shortening the word.
    state = nextRandom(state);
    const g = state % (slotCount - 1);
    const at = (state >>> 8) % (bytes.length + 1);
    const sq = ((state >>> 16) & 1) === 1 ? ~g & 255 : g;
    bytes.splice(at, 0, sq, sq);
  }
  return Uint8Array.from(bytes);
}

function encodeMapQueue(slotCount: number, order: readonly number[]): Uint8Array {
  const queue = Array.from({ length: slotCount }, (_, index) => index);
  const bits: number[] = [];
  for (let w = 0; w < slotCount; w++) {
    const index = queue.indexOf(order[w]!);
    for (let requeue = 0; requeue < index; requeue++) bits.push(0);
    bits.push(1);
    const removed = queue.splice(0, index + 1);
    for (let requeue = 0; requeue < index; requeue++) queue.push(removed[requeue]!);
  }
  const bitCount = bits.length;
  const prog = new Uint8Array(2 + ((bitCount + 7) >>> 3));
  prog[0] = bitCount & 255;
  prog[1] = (bitCount >>> 8) & 255;
  for (let i = 0; i < bitCount; i++) {
    if (bits[i] === 1) {
      prog[2 + (i >> 3)] = prog[2 + (i >> 3)]! | (1 << (i & 7));
    }
  }
  return prog;
}

function encodePingPong(slotCount: number, order: readonly number[], seed: number): Uint8Array {
  const current = Array.from({ length: slotCount }, (_, index) => index);
  const pairs: number[] = [];
  for (let w = 0; w < slotCount; w++) {
    const p = current.indexOf(order[w]!, w);
    if (p !== w) {
      pairs.push(w, p);
      const swap = current[w]!;
      current[w] = current[p]!;
      current[p] = swap;
    }
  }
  const state = nextRandom(seed ^ 0x51ed270b);
  if ((state & 1) === 1) {
    const i = state % slotCount;
    const j = (state >>> 9) % slotCount;
    if (i === j) pairs.push(i, j);
    else pairs.push(i, j, i, j);
  }
  return Uint8Array.from(pairs);
}

function solveTicket(
  engine: ChaosEngineId,
  slotCount: number,
  prog: Uint8Array,
  salt: number,
  targetOut32: number,
  plan?: unknown,
): number {
  let s0: number;
  if (engine === 0) {
    s0 = inverseBraid(targetOut32, prog);
  } else if (engine === 1) {
    s0 = (mapQueueHash(slotCount, prog) ^ targetOut32) >>> 0;
  } else if (engine === 2) {
    s0 = (pingPongHashOf(prog) ^ targetOut32) >>> 0;
  } else if (engine === 3) {
    s0 = (combinatorSpineHash(prog) ^ targetOut32) >>> 0;
  } else if (engine === 4) {
    s0 = (invertibleDagHash(prog) ^ invertibleDagMask(plan, prog) ^ targetOut32) >>> 0;
  } else {
    throw new RangeError(`chaos engine ${String(engine)} has no ticket solver`);
  }
  return ticketFromS0(s0, salt);
}

export function synthesizeChaosHopOrder(
  engine: ChaosEngineId,
  slotCount: number,
  order: readonly number[],
  targetOut32: number,
  salt: number,
  seed: number,
  plan?: unknown,
  hijackedOps?: readonly HijackedEdgeOp[],
): ChaosSynthesis {
  let prog: Uint8Array;
  if (engine === 0) {
    prog = encodeBraid(slotCount, order, seed);
  } else if (engine === 1) {
    prog = encodeMapQueue(slotCount, order);
  } else if (engine === 2) {
    prog = encodePingPong(slotCount, order, seed);
  } else if (engine === 3) {
    prog = encodeCombinatorSpine(slotCount, order, seed);
  } else if (engine === 4) {
    prog = encodeInvertibleDag(slotCount, order, seed, plan, hijackedOps);
  } else {
    throw new RangeError(`chaos engine ${String(engine)} has no synthesizer`);
  }
  return {
    prog,
    ticket: solveTicket(engine, slotCount, prog, salt, targetOut32, plan),
  };
}

export function synthesizeChaosHop(
  engine: ChaosEngineId,
  slotCount: number,
  from: readonly number[] | undefined,
  to: readonly number[] | undefined,
  targetOut32: number,
  salt: number,
  seed: number,
  plan?: unknown,
  hijackedOps?: readonly HijackedEdgeOp[],
): ChaosSynthesis {
  return synthesizeChaosHopOrder(
    engine,
    slotCount,
    layoutOrder(slotCount, from, to),
    targetOut32,
    salt,
    seed,
    plan,
    hijackedOps,
  );
}
