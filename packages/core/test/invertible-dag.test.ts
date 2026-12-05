import { describe, expect, it } from 'vitest';
import { buildChaosPlans } from '../src/runtime/chaos/plans.js';
import {
  createInvertiblePlan,
  forwardDag,
  inverseDag,
  oddInverse,
  rotl32,
  runInvertibleDag,
  type BinaryAtom,
  type DagPlan,
  type UnaryAtom,
} from '../src/runtime/chaos/invertible.js';
import { runChaosHop, synthesizeChaosHop } from '../src/runtime/chaos/index.js';
import { emitChaosSupport } from '../src/runtime/codegen/chaos.js';
import { remapSlots } from '../src/runtime/slots.js';
import type { SlotFile } from '../src/runtime/types.js';

function makeRandom(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
}

function shuffle(length: number, seed: number): number[] {
  const random = makeRandom(seed);
  const values = Array.from({ length }, (_, index) => index);
  for (let index = values.length - 1; index > 0; index--) {
    const swap = random() % (index + 1);
    const value = values[index]!;
    values[index] = values[swap]!;
    values[swap] = value;
  }
  return values;
}

function slotsOf(kind: 'array' | 'int' | 'float', length: number): SlotFile {
  if (kind === 'int') return Int32Array.from({ length }, (_, index) => index * 7 - 3);
  if (kind === 'float') return Float64Array.from({ length }, (_, index) => index / 3 - 1);
  return Array.from({ length }, (_, index) => `v${String(index)}`);
}

function planOf(a: readonly UnaryAtom[], b: readonly UnaryAtom[] = [], binary?: BinaryAtom): DagPlan {
  return { groups: [{ ...(binary === undefined ? {} : { binary }), a, b }] };
}

const BOUNDARY = [0, 1, -1, 0x7fffffff, -0x80000000, 0x55555555, -0x55555556, 0x12345678];

const UNARY_ATOMS: readonly UnaryAtom[] = [
  { kind: 'affine', odd: 3, add: 7 },
  { kind: 'affine', odd: -1, add: 0x12345678 },
  { kind: 'rot', r: 1 },
  { kind: 'rot', r: 13 },
  { kind: 'rot', r: 31 },
  { kind: 'tfunc', c: 5 },
  { kind: 'tfunc', c: 7 },
  { kind: 'xor', k: 0x5a5a5a5a },
  { kind: 'xor', k: -1 },
];

const BINARY_ATOMS: readonly BinaryAtom[] = [
  { kind: 'shear' },
  { kind: 'feistel', r: 7 },
  { kind: 'quandle', r: 19 },
  { kind: 'swap' },
];

type EmittedChaos = (
  engine: number,
  slots: SlotFile,
  ticket: number,
  salt: number,
  prog: Uint8Array,
) => { s: SlotFile; o: number };

function compileChaos(seed: number): EmittedChaos {
  const lines = emitChaosSupport([4], { seed, plans: buildChaosPlans(seed) });
  return new Function(
    `"use strict"; return (() => {\n${lines.join('\n')}\nreturn _$ch;\n})();`,
  )() as EmittedChaos;
}

describe('InvertibleDag atoms (M3.2b)', () => {
  it('inverts every unary atom over boundaries and random vectors', () => {
    const random = makeRandom(0x1234);
    for (const atom of UNARY_ATOMS) {
      const plan = planOf([atom]);
      for (const x of BOUNDARY) {
        const [a, b] = forwardDag(plan, x, 0x2468);
        const [rx, rb] = inverseDag(plan, a, b);
        expect(rx).toBe(x | 0);
        expect(rb).toBe(0x2468);
      }
      for (let index = 0; index < 10_000; index++) {
        const x = (random() | 0) ^ 0x80000000;
        const y = random() | 0;
        const [a, b] = forwardDag(plan, x, y);
        const [rx, ry] = inverseDag(plan, a, b);
        expect(rx).toBe(x);
        expect(ry).toBe(y);
      }
    }
  });

  it('inverts every binary atom together with lane atoms', () => {
    const random = makeRandom(0x5678);
    for (const binary of BINARY_ATOMS) {
      const plan = planOf([{ kind: 'xor', k: 0x13579bdf }], [{ kind: 'rot', r: 5 }], binary);
      for (const x of BOUNDARY) {
        const [a, b] = forwardDag(plan, x, -x);
        const [rx, ry] = inverseDag(plan, a, b);
        expect(rx).toBe(x | 0);
        expect(ry).toBe((-x) | 0);
      }
      for (let index = 0; index < 10_000; index++) {
        const x = random() | 0;
        const y = random() | 0;
        const [a, b] = forwardDag(plan, x, y);
        const [rx, ry] = inverseDag(plan, a, b);
        expect(rx).toBe(x);
        expect(ry).toBe(y);
      }
    }
  });

  it('computes odd multipliers modulo 2^32', () => {
    const random = makeRandom(0x9abc);
    for (const odd of [1, 3, 5, -1, 0x7fffffff, (random() | 1) | 0]) {
      expect(Math.imul(odd, oddInverse(odd))).toBe(1);
    }
  });
});

describe('InvertibleDag build plan (M3.2b)', () => {
  it('is deterministic per seed and varies across seeds', () => {
    expect(createInvertiblePlan(7)).toEqual(createInvertiblePlan(7));
    expect(createInvertiblePlan(7)).not.toEqual(createInvertiblePlan(8));
  });

  it('round-trips the full plan in both directions', () => {
    const random = makeRandom(0xdef0);
    for (const seed of [1, 2, 3, 0xdeadbeef]) {
      const plan = createInvertiblePlan(seed);
      expect(plan.groups.length).toBeGreaterThanOrEqual(3);
      for (let index = 0; index < 10_000; index++) {
        const x = random() | 0;
        const y = random() | 0;
        const [a, b] = forwardDag(plan, x, y);
        const [rx, ry] = inverseDag(plan, a, b);
        expect(rx).toBe(x);
        expect(ry).toBe(y);
      }
    }
  });

  it('taints the route mask from both lanes', () => {
    const plan = createInvertiblePlan(5);
    const mask = (a: number, b: number): number => {
      const [x, y] = forwardDag(plan, a, b);
      return (x ^ rotl32(y, 13)) >>> 0;
    };
    expect(mask(0, 0)).not.toBe(mask(1, 0));
    expect(mask(0, 0)).not.toBe(mask(0, 1));
  });

  it('rejects malformed plans', () => {
    expect(() => runInvertibleDag(slotsOf('array', 4), 0, new Uint8Array(0), undefined)).toThrow(
      RangeError,
    );
    expect(() => runInvertibleDag(slotsOf('array', 4), 0, new Uint8Array(0), {})).toThrow(
      RangeError,
    );
  });
});

describe('InvertibleDag route round trip (M3.2b)', () => {
  for (const length of [1, 2, 5, 17, 40]) {
    it(`reproduces layout and route (N=${String(length)})`, () => {
      const seed = 0x51ed + length;
      const plan = buildChaosPlans(seed).get(4);
      expect(plan).toBeDefined();
      const from = shuffle(length, 11 + length);
      const to = shuffle(length, 29 + length);
      const target = ((0x0123 << 16) | (0x45 + length)) >>> 0;
      const salt = 0xbeef;
      const hop = synthesizeChaosHop(4, length, from, to, target, salt, seed, plan);
      for (const kind of ['array', 'int', 'float'] as const) {
        const slots = slotsOf(kind, length);
        const result = runChaosHop(4, slots, hop.ticket, salt, hop.prog, plan);
        expect(result.out32).toBe(target);
        expect(result.slots).toEqual(remapSlots(slots, from, to));
        expect(result.slots).toBeInstanceOf(
          kind === 'int' ? Int32Array : kind === 'float' ? Float64Array : Array,
        );
      }
    });
  }

  it('never throws on a tampered program with a valid plan', () => {
    const plan = createInvertiblePlan(3);
    let state = 0x9e3779b1;
    for (let trial = 0; trial < 200; trial++) {
      state = (Math.imul(state ^ (trial + 1), 0x01000193) >>> 0) || 1;
      const prog = new Uint8Array(state % 64);
      for (let index = 0; index < prog.length; index++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        prog[index] = state >>> 24;
      }
      expect(() => runInvertibleDag(slotsOf('int', 8), state, prog, plan)).not.toThrow();
    }
  });

  it('requires a plan at run and emit time', () => {
    const plan = createInvertiblePlan(1);
    const hop = synthesizeChaosHop(4, 8, undefined, undefined, 0x12345678, 5, 7, plan);
    expect(() =>
      runChaosHop(4, slotsOf('array', 8), hop.ticket, 5, hop.prog),
    ).toThrow(RangeError);
    expect(() => emitChaosSupport([4])).toThrow(RangeError);
  });

  it('applies hijacked Int32 ops after the spine and matches the emitted arm', () => {
    const seed = 0x51ed;
    const plan = buildChaosPlans(seed).get(4);
    const emitted = compileChaos(seed);
    const length = 6;
    const from = shuffle(length, 3);
    const to = shuffle(length, 9);
    const ops = [
      { op: 'ADD_I32', dst: 0, a: 0, b: 1 },
      { op: 'SUB_I32', dst: 2, a: 2, b: 0 },
      { op: 'BIT_XOR', dst: 3, a: 1, b: 2 },
    ] as const;
    const salt = 0x1234;
    const hop = synthesizeChaosHop(
      4,
      length,
      from,
      to,
      0x0badf00d,
      salt,
      seed,
      plan,
      ops,
    );
    const slots = Int32Array.from([10, 20, 30, 40, 50, 60]);
    const applied = new Int32Array(remapSlots(slots, from, to) as Int32Array);
    applied[0] = (applied[0]! + applied[1]!) | 0;
    applied[2] = (applied[2]! - applied[0]!) | 0;
    applied[3] = applied[1]! ^ applied[2]!;

    const actual = runChaosHop(4, slots, hop.ticket, salt, hop.prog, plan);
    expect(actual.slots).toEqual(applied);
    expect(actual.out32).toBe(0x0badf00d);
    const emittedResult = emitted(4, slots, hop.ticket, salt, hop.prog);
    expect(emittedResult.s).toEqual(applied);
    expect(emittedResult.o).toBe(actual.out32);
  });

  it('matches the emitted _ch arm for every slot kind', () => {
    const seed = 0x51ed;
    const emitted = compileChaos(seed);
    const plans = buildChaosPlans(seed);
    const plan = plans.get(4);
    for (const length of [1, 5, 17, 40]) {
      const from = shuffle(length, 41 + length);
      const to = shuffle(length, 73 + length);
      const salt = 0x4321;
      const hop = synthesizeChaosHop(4, length, from, to, 0x0badf00d, salt, seed, plan);
      for (const kind of ['array', 'int', 'float'] as const) {
        const slots = slotsOf(kind, length);
        const expected = runChaosHop(4, slots, hop.ticket, salt, hop.prog, plan);
        const actual = emitted(4, slots, hop.ticket, salt, hop.prog);
        expect(actual.s).toEqual(expected.slots);
        expect(actual.s).toBeInstanceOf(
          kind === 'int' ? Int32Array : kind === 'float' ? Float64Array : Array,
        );
        expect(actual.o).toBe(expected.out32);
      }
    }
  });

  it('emits a different AST per build seed', () => {
    const first = emitChaosSupport([4], { seed: 1, plans: buildChaosPlans(1) }).join('\n');
    const second = emitChaosSupport([4], { seed: 2, plans: buildChaosPlans(2) }).join('\n');
    expect(first).not.toBe(second);
  });
});
