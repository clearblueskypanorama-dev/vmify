import { invertTFunction, tFunction } from '../../isa/tfunction.js';
import { createSeededPrng } from '../../mutation/prng.js';
import { copySlotFile } from '../slots.js';
import type { EdgeTailOp, SlotFile } from '../types.js';
import type { ChaosRunResult } from './index.js';
import {
  encodeSpineProgram,
  encodeSpineSteps,
  resolveSpineStepCount,
  SPINE_TAG_B,
  SPINE_TAG_C,
  SPINE_TAG_S,
  spineStepMix,
} from './spine.js';

/**
 * Engine 4: `Constructive Invertible DAG` (`docs/IR.md` §4.16, `D29`).
 *
 * `DagPlan` is built once per build seed and shared by every hop. The plan is
 * a short chain of invertible `Int32` atoms over two lanes. Each hop carries
 * its own `a0`/`b0` in `prog` and uses the forward DAG to derive `m32`, which
 * is folded into `out32` (Taint Coupling). Slot values are only rearranged by
 * the shared transposition spine; `M3.2c` reuses `m32` for hijacked writes.
 *
 * The plan never travels on the wire: it is passed through `chaosPlans` at
 * emit time and `runVm` time.
 */

const CHAOS_SEED = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const HEADER_BYTES = 8;
const STEP_OFFSET = 2 + HEADER_BYTES;
const MASK_ROTATION = 13;

const HIJACK_TAGS: Readonly<Record<EdgeTailOp['op'], number>> = {
  ADD_I32: 0,
  SUB_I32: 1,
  BIT_XOR: 2,
  AFFINE32: 3,
  XOR_MASK: 4,
};

export type UnaryAtom =
  | { readonly kind: 'affine'; readonly odd: number; readonly add: number }
  | { readonly kind: 'rot'; readonly r: number }
  | { readonly kind: 'tfunc'; readonly c: number }
  | { readonly kind: 'xor'; readonly k: number };

export type BinaryAtom =
  | { readonly kind: 'shear' }
  | { readonly kind: 'feistel'; readonly r: number }
  | { readonly kind: 'quandle'; readonly r: number }
  | { readonly kind: 'swap' };

export interface DagGroup {
  readonly binary?: BinaryAtom;
  readonly a: readonly UnaryAtom[];
  readonly b: readonly UnaryAtom[];
}

export interface DagPlan {
  readonly groups: readonly DagGroup[];
}

export function rotl32(x: number, r: number): number {
  const shift = r & 31;
  if (shift === 0) return x | 0;
  return ((x << shift) | (x >>> (32 - shift))) | 0;
}

export function rotr32(x: number, r: number): number {
  const shift = r & 31;
  if (shift === 0) return x | 0;
  return ((x >>> shift) | (x << (32 - shift))) | 0;
}

/** Inverse of an odd `Int32` multiplier modulo 2^32 (Newton doubling). */
export function oddInverse(odd: number): number {
  let inverse = odd | 0;
  for (let i = 0; i < 5; i++) {
    inverse = Math.imul(inverse, (2 - Math.imul(odd, inverse)) | 0) | 0;
  }
  return inverse | 0;
}

function applyUnary(x: number, atom: UnaryAtom): number {
  switch (atom.kind) {
    case 'affine':
      return (Math.imul(x, atom.odd) + atom.add) | 0;
    case 'rot':
      return rotl32(x, atom.r);
    case 'tfunc':
      return tFunction(x, atom.c);
    default:
      return (x ^ atom.k) | 0;
  }
}

function invertUnary(y: number, atom: UnaryAtom): number {
  switch (atom.kind) {
    case 'affine':
      return Math.imul((y - atom.add) | 0, oddInverse(atom.odd)) | 0;
    case 'rot':
      return rotr32(y, atom.r);
    case 'tfunc':
      return invertTFunction(y, atom.c);
    default:
      return (y ^ atom.k) | 0;
  }
}

function applyBinary(a: number, b: number, atom: BinaryAtom): [number, number] {
  switch (atom.kind) {
    case 'shear':
      return [(a + b) | 0, b];
    case 'feistel': {
      const nextA = (a + b) | 0;
      return [nextA, (b ^ rotl32(nextA, atom.r)) | 0];
    }
    case 'quandle':
      return [(a ^ rotl32(b, atom.r)) | 0, b];
    default:
      return [b, a];
  }
}

function invertBinary(a: number, b: number, atom: BinaryAtom): [number, number] {
  switch (atom.kind) {
    case 'shear':
      return [(a - b) | 0, b];
    case 'feistel': {
      const previousB = (b ^ rotl32(a, atom.r)) | 0;
      return [(a - previousB) | 0, previousB];
    }
    case 'quandle':
      return [(a ^ rotl32(b, atom.r)) | 0, b];
    default:
      return [b, a];
  }
}

export function forwardDag(plan: DagPlan, a: number, b: number): [number, number] {
  let x = a | 0;
  let y = b | 0;
  for (const group of plan.groups) {
    if (group.binary !== undefined) [x, y] = applyBinary(x, y, group.binary);
    for (const atom of group.a) x = applyUnary(x, atom);
    for (const atom of group.b) y = applyUnary(y, atom);
  }
  return [x, y];
}

export function inverseDag(plan: DagPlan, a: number, b: number): [number, number] {
  let x = a | 0;
  let y = b | 0;
  for (let index = plan.groups.length - 1; index >= 0; index--) {
    const group = plan.groups[index]!;
    for (let atom = group.b.length - 1; atom >= 0; atom--) {
      y = invertUnary(y, group.b[atom]!);
    }
    for (let atom = group.a.length - 1; atom >= 0; atom--) {
      x = invertUnary(x, group.a[atom]!);
    }
    if (group.binary !== undefined) [x, y] = invertBinary(x, y, group.binary);
  }
  return [x, y];
}

export function asDagPlan(plan: unknown): DagPlan {
  if (typeof plan !== 'object' || plan === null) {
    throw new RangeError('invertible-dag requires a DagPlan build plan');
  }
  const groups = (plan as { groups?: unknown }).groups;
  if (!Array.isArray(groups) || groups.length === 0) {
    throw new RangeError('invertible-dag requires a DagPlan with at least one group');
  }
  for (const group of groups) {
    if (
      typeof group !== 'object' ||
      group === null ||
      !Array.isArray((group as DagGroup).a) ||
      !Array.isArray((group as DagGroup).b)
    ) {
      throw new RangeError('invertible-dag DagPlan group is malformed');
    }
  }
  return plan as DagPlan;
}

function unaryAtoms(prng: ReturnType<typeof createSeededPrng>, count: number): UnaryAtom[] {
  const atoms: UnaryAtom[] = [];
  for (let index = 0; index < count; index++) {
    switch (prng.nextInt(4)) {
      case 0:
        atoms.push({ kind: 'affine', odd: (prng.nextU32() | 1) | 0, add: prng.nextU32() | 0 });
        break;
      case 1:
        atoms.push({ kind: 'rot', r: 1 + prng.nextInt(31) });
        break;
      case 2:
        atoms.push({ kind: 'tfunc', c: 5 + 2 * (prng.nextU32() & 1) });
        break;
      default:
        atoms.push({ kind: 'xor', k: prng.nextU32() | 0 });
        break;
    }
  }
  return atoms;
}

export function createInvertiblePlan(buildSeed: number): DagPlan {
  const prng = createSeededPrng(buildSeed);
  const groups: DagGroup[] = [];
  const depth = 3 + prng.nextInt(3);
  for (let index = 0; index < depth; index++) {
    let binary: BinaryAtom | undefined;
    if (prng.nextInt(100) < 75) {
      switch (prng.nextInt(4)) {
        case 0:
          binary = { kind: 'shear' };
          break;
        case 1:
          binary = { kind: 'feistel', r: 1 + prng.nextInt(31) };
          break;
        case 2:
          binary = { kind: 'quandle', r: 1 + prng.nextInt(31) };
          break;
        default:
          binary = { kind: 'swap' };
          break;
      }
    }
    groups.push({
      ...(binary === undefined ? {} : { binary }),
      a: unaryAtoms(prng, 1 + prng.nextInt(3)),
      b: unaryAtoms(prng, 1 + prng.nextInt(3)),
    });
  }
  return { groups };
}

function readHeader(prog: Uint8Array): [number, number] {
  if (prog.length < STEP_OFFSET) return [0, 0];
  return [
    (prog[2]! | (prog[3]! << 8) | (prog[4]! << 16) | (prog[5]! << 24)) | 0,
    (prog[6]! | (prog[7]! << 8) | (prog[8]! << 16) | (prog[9]! << 24)) | 0,
  ];
}

function maskOf(plan: DagPlan, a0: number, b0: number): number {
  const [a, b] = forwardDag(plan, a0, b0);
  return (a ^ rotl32(b, MASK_ROTATION)) >>> 0;
}

function swapAt(out: SlotFile, a: number, b: number): void {
  if (a === b || a < 0 || b < 0 || a >= out.length || b >= out.length) return;
  const value = out[a]!;
  out[a] = out[b]!;
  out[b] = value;
}

/** Runs the compiled DAG; never throws on truncated or tampered programs. */
export function runInvertibleDag(
  slots: SlotFile,
  s0: number,
  prog: Uint8Array,
  plan: unknown,
): ChaosRunResult {
  const dag = asDagPlan(plan);
  const out = copySlotFile(slots);
  const [a0, b0] = readHeader(prog);
  let hash = CHAOS_SEED;
  hash = Math.imul((hash ^ a0) >>> 0, FNV_PRIME) >>> 0;
  hash = Math.imul((hash ^ b0) >>> 0, FNV_PRIME) >>> 0;

  const count = resolveSpineStepCount(prog);
  let pc = STEP_OFFSET;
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
  const mask = maskOf(dag, a0, b0);
  if (pc + 6 <= prog.length) {
    const hijackCount = prog[pc]! | (prog[pc + 1]! << 8);
    const expectedMask =
      (prog[pc + 2]! |
        (prog[pc + 3]! << 8) |
        (prog[pc + 4]! << 16) |
        (prog[pc + 5]! << 24)) >>>
      0;
    pc += 6;
    for (let index = 0; index < hijackCount && pc < prog.length; index++) {
      const tag = prog[pc++]!;
      if (tag < 3) {
        if (pc + 6 > prog.length) break;
        const dst = prog[pc]! | (prog[pc + 1]! << 8);
        pc += 2;
        const a = prog[pc]! | (prog[pc + 1]! << 8);
        pc += 2;
        const b = prog[pc]! | (prog[pc + 1]! << 8);
        pc += 2;
        if (dst >= out.length) continue;
        const left = out[a] as number;
        const right = out[b] as number;
        let value: number;
        if (tag === 0) value = (left + right) | 0;
        else if (tag === 1) value = (left - right) | 0;
        else value = left ^ right;
        out[dst] = (value ^ mask ^ expectedMask) | 0;
      } else if (tag === 3) {
        if (pc + 12 > prog.length) break;
        const dst = prog[pc]! | (prog[pc + 1]! << 8);
        pc += 2;
        const src = prog[pc]! | (prog[pc + 1]! << 8);
        pc += 2;
        const odd = (prog[pc]! | (prog[pc + 1]! << 8) | (prog[pc + 2]! << 16) | (prog[pc + 3]! << 24)) | 0;
        pc += 4;
        const add = (prog[pc]! | (prog[pc + 1]! << 8) | (prog[pc + 2]! << 16) | (prog[pc + 3]! << 24)) | 0;
        pc += 4;
        if (dst >= out.length) continue;
        out[dst] = (Math.imul(out[src] as number, odd) + add ^ mask ^ expectedMask) | 0;
      } else if (tag === 4) {
        if (pc + 8 > prog.length) break;
        const dst = prog[pc]! | (prog[pc + 1]! << 8);
        pc += 2;
        const src = prog[pc]! | (prog[pc + 1]! << 8);
        pc += 2;
        const key = (prog[pc]! | (prog[pc + 1]! << 8) | (prog[pc + 2]! << 16) | (prog[pc + 3]! << 24)) | 0;
        pc += 4;
        if (dst >= out.length) continue;
        out[dst] = ((out[src] as number) ^ key ^ mask ^ expectedMask) | 0;
      } else {
        break;
      }
    }
  }
  return { slots: out, out32: (hash ^ mask ^ s0) >>> 0 };
}

/** Build-time hash and mask; no slot values are read. */
export function invertibleDagHash(prog: Uint8Array): number {
  const [a0, b0] = readHeader(prog);
  let hash = CHAOS_SEED;
  hash = Math.imul((hash ^ a0) >>> 0, FNV_PRIME) >>> 0;
  hash = Math.imul((hash ^ b0) >>> 0, FNV_PRIME) >>> 0;
  const count = resolveSpineStepCount(prog);
  let pc = STEP_OFFSET;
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

export function invertibleDagMask(plan: unknown, prog: Uint8Array): number {
  const dag = asDagPlan(plan);
  const [a0, b0] = readHeader(prog);
  return maskOf(dag, a0, b0);
}

export function encodeInvertibleDag(
  slotCount: number,
  order: readonly number[],
  seed: number,
  plan: unknown,
  hijackedOps?: readonly EdgeTailOp[],
): Uint8Array {
  const dag = asDagPlan(plan);
  const steps = encodeSpineSteps(slotCount, order, seed ^ 0x5bf03635);
  const prng = createSeededPrng(seed ^ 0x243f6a88);
  const a0 = prng.nextU32() | 0;
  const b0 = prng.nextU32() | 0;
  const prog = encodeSpineProgram(steps, [
    a0 & 255,
    (a0 >>> 8) & 255,
    (a0 >>> 16) & 255,
    (a0 >>> 24) & 255,
    b0 & 255,
    (b0 >>> 8) & 255,
    (b0 >>> 16) & 255,
    (b0 >>> 24) & 255,
  ]);
  if (hijackedOps === undefined || hijackedOps.length === 0) return prog;

  const expectedMask = maskOf(dag, a0, b0);
  const tailBytes = hijackedOps.reduce(
    (total, op) =>
      total +
      (op.op === 'AFFINE32' ? 13 : op.op === 'XOR_MASK' ? 9 : 7),
    6,
  );
  const tail = new Uint8Array(tailBytes);
  tail[0] = hijackedOps.length & 255;
  tail[1] = (hijackedOps.length >>> 8) & 255;
  tail[2] = expectedMask & 255;
  tail[3] = (expectedMask >>> 8) & 255;
  tail[4] = (expectedMask >>> 16) & 255;
  tail[5] = (expectedMask >>> 24) & 255;
  let pc = 6;
  const write16 = (value: number): void => {
    tail[pc++] = value & 255;
    tail[pc++] = (value >>> 8) & 255;
  };
  const write32 = (value: number): void => {
    tail[pc++] = value & 255;
    tail[pc++] = (value >>> 8) & 255;
    tail[pc++] = (value >>> 16) & 255;
    tail[pc++] = (value >>> 24) & 255;
  };
  for (const op of hijackedOps) {
    tail[pc++] = HIJACK_TAGS[op.op];
    write16(op.dst);
    write16(op.a);
    if (op.op === 'AFFINE32') {
      write32(op.odd);
      write32(op.add);
    } else if (op.op === 'XOR_MASK') {
      write32(op.mask);
    } else {
      write16(op.b);
    }
  }
  const combined = new Uint8Array(prog.length + tail.length);
  combined.set(prog, 0);
  combined.set(tail, prog.length);
  return combined;
}
