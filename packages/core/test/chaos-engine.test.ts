import { describe, expect, it } from 'vitest';
import {
  CHAOS_MAX_SLOTS,
  chaosEngineSupported,
  layoutOrder,
  runChaosHop,
  synthesizeChaosHop,
} from '../src/runtime/chaos/index.js';
import { buildChaosPlans } from '../src/runtime/chaos/plans.js';
import { remapSlots } from '../src/runtime/slots.js';
import type { ChaosEngineId, SlotFile } from '../src/runtime/types.js';

const ENGINES: readonly ChaosEngineId[] = [0, 1, 2, 3, 4];

function planFor(engine: ChaosEngineId, seed = 0x51ed): unknown {
  return engine === 4 ? buildChaosPlans(seed).get(4) : undefined;
}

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

function makeSlots(length: number): unknown[] {
  return Array.from({ length }, (_, index) => `v${String(index)}`);
}

describe('chaos layout composition', () => {
  it('maps a source layout onto a target layout', () => {
    const length = 11;
    const from = shuffle(length, 3);
    const to = shuffle(length, 9);
    const order = layoutOrder(length, from, to);
    const stable = makeSlots(length);
    const expected = remapSlots(stable, from, to);
    const actual = order.map((source) => stable[source]);
    expect(actual).toEqual(expected);
  });

  it('treats a missing layout as identity', () => {
    expect(layoutOrder(4, undefined, undefined)).toEqual([0, 1, 2, 3]);
    const to = [2, 0, 3, 1];
    expect(layoutOrder(4, undefined, to)).toEqual([1, 3, 0, 2]);
  });
});

describe('chaos hop round trip', () => {
  for (const engine of ENGINES) {
    for (const length of [1, 2, 5, 17, 40]) {
      it(`engine ${String(engine)} moves slots and routes to the target (N=${String(length)})`, () => {
        const from = shuffle(length, 11 + length);
        const to = shuffle(length, 29 + length);
        const target = (0x0123 << 16) | (0x45 + length);
        const salt = 0xbeef;
        const plan = planFor(engine);
        const hop = synthesizeChaosHop(engine, length, from, to, target, salt, 0x51ed, plan);
        const slots = makeSlots(length) as SlotFile;
        const result = runChaosHop(engine, slots, hop.ticket, salt, hop.prog, plan);
        expect(result.out32).toBe(target >>> 0);
        expect(result.slots).toEqual(remapSlots(slots, from, to));
      });
    }
  }

  it('keeps the input SlotFile kind', () => {
    for (const engine of ENGINES) {
      const plan = planFor(engine);
      const ints = new Int32Array([1, 2, 3, 4]);
      const floats = new Float64Array([1.5, -0, 3.25, NaN]);
      expect(
        runChaosHop(engine, ints, 1, 2, new Uint8Array([1, 2]), plan).slots,
      ).toBeInstanceOf(Int32Array);
      expect(
        runChaosHop(engine, floats, 1, 2, new Uint8Array([1, 2]), plan).slots,
      ).toBeInstanceOf(Float64Array);
    }
  });

  it('changes the route when the salt is transplanted', () => {
    for (const engine of ENGINES) {
      const plan = planFor(engine);
      const hop = synthesizeChaosHop(engine, 8, undefined, undefined, 0x12345678, 1, 7, plan);
      const first = runChaosHop(engine, makeSlots(8), hop.ticket, 1, hop.prog, plan);
      const second = runChaosHop(engine, makeSlots(8), hop.ticket, 2, hop.prog, plan);
      expect(second.out32).not.toBe(first.out32);
    }
  });

  it('derives the 2-lane key from the route and hop key', () => {
    for (const engine of ENGINES) {
      const plan = planFor(engine);
      const hop = synthesizeChaosHop(engine, 8, undefined, undefined, 0x12345678, 1, 7, plan);
      const result = runChaosHop(
        engine,
        makeSlots(8),
        hop.ticket,
        1,
        hop.prog,
        plan,
        0xdeadbeef,
      );
      expect(result.key32).toBe((result.out32 ^ 0xdeadbeef) >>> 0);
    }
  });

  it('never throws on a tampered program', () => {
    for (const engine of ENGINES) {
      const plan = planFor(engine);
      const slots = makeSlots(6);
      expect(() =>
        runChaosHop(
          engine,
          slots,
          0xffffffff,
          0xffff,
          new Uint8Array([255, 255, 255, 255]),
          plan,
        ),
      ).not.toThrow();
    }
  });

  it('exercises both positive (σ_g) and inverse (σ_g⁻¹) braid generators', () => {
    const length = 12;
    const from = shuffle(length, 7);
    const to = shuffle(length, 13);
    const target = 0x03020104;
    const salt = 0x4242;
    const hop = synthesizeChaosHop(0, length, from, to, target, salt, 99);
    const hasPositive = Array.from(hop.prog).some((byte) => ((byte << 24) >> 24) >= 0);
    const hasNegative = Array.from(hop.prog).some((byte) => ((byte << 24) >> 24) < 0);
    expect(hasPositive).toBe(true);
    expect(hasNegative).toBe(true);
    const slots = makeSlots(length) as SlotFile;
    const result = runChaosHop(0, slots, hop.ticket, salt, hop.prog);
    expect(result.out32).toBe(target >>> 0);
    expect(result.slots).toEqual(remapSlots(slots, from, to));
  });

  it('runs MapQueue at N=160 via single forEach live re-insertion without O(N³) blowup', () => {
    const length = 160;
    const from = shuffle(length, 21);
    const to = shuffle(length, 37);
    const target = 0x00020045;
    const hop = synthesizeChaosHop(1, length, from, to, target, 0x1111, 5);
    const slots = makeSlots(length) as SlotFile;
    const result = runChaosHop(1, slots, hop.ticket, 0x1111, hop.prog);
    expect(result.out32).toBe(target >>> 0);
    expect(result.slots).toEqual(remapSlots(slots, from, to));
  });
});

describe('engine support limits', () => {
  it('matches the documented slot ceilings', () => {
    expect(CHAOS_MAX_SLOTS).toEqual({ 0: 128, 1: 361, 2: 256, 3: 256, 4: 256 });
    for (const engine of ENGINES) {
      const limit = CHAOS_MAX_SLOTS[engine];
      expect(chaosEngineSupported(engine, limit)).toBe(true);
      expect(chaosEngineSupported(engine, limit + 1)).toBe(false);
    }
  });
});
