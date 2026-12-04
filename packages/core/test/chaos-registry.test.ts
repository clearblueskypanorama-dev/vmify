import { describe, expect, it } from 'vitest';
import { emitChaosSupport } from '../src/runtime/codegen/chaos.js';
import {
  runChaosEngine,
  runChaosHop,
  synthesizeChaosHopOrder,
} from '../src/runtime/chaos/index.js';
import {
  chaosEngineFor,
  chaosEngineIdFor,
  chaosEngines,
  hasChaosEngine,
  nextChaosEngine,
} from '../src/runtime/chaos/registry.js';
import { buildChaosPlans } from '../src/runtime/chaos/plans.js';
import type { ChaosEngineId, SlotFile } from '../src/runtime/types.js';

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
  if (kind === 'int') {
    return Int32Array.from({ length }, (_, index) => index * 7 - 3);
  }
  if (kind === 'float') {
    return Float64Array.from({ length }, (_, index) => index / 3);
  }
  return Array.from({ length }, (_, index) => `v${String(index)}`);
}

type EmittedChaos = (
  engine: ChaosEngineId,
  slots: SlotFile,
  ticket: number,
  salt: number,
  prog: Uint8Array,
) => { s: SlotFile; o: number };

function compileChaos(
  engines: readonly ChaosEngineId[],
  plans?: ReadonlyMap<number, unknown>,
): EmittedChaos {
  const lines = emitChaosSupport(
    engines,
    plans === undefined ? {} : { seed: 0, plans },
  );
  return new Function(
    `"use strict"; return (() => {\n${lines.join('\n')}\nreturn _ch;\n})();`,
  )() as EmittedChaos;
}

describe('chaos engine registry (M3.0)', () => {
  it('registers the static pool in id order with stable names', () => {
    expect(chaosEngines().map((plugin) => [plugin.id, plugin.name])).toEqual([
      [0, 'braid'],
      [1, 'map-queue'],
      [2, 'gen-ping-pong'],
      [3, 'combinator-spine'],
      [4, 'invertible-dag'],
    ]);
    expect(chaosEngineIdFor('map-queue')).toBe(1);
    expect(() => chaosEngineIdFor('missing')).toThrow(RangeError);
    expect(hasChaosEngine(0)).toBe(true);
    expect(hasChaosEngine(9)).toBe(false);
    expect(chaosEngineFor(9)).toBeUndefined();
  });

  it('keeps the acyclic fallback chain', () => {
    expect(nextChaosEngine(0)).toBe(1);
    expect(nextChaosEngine(1)).toBeUndefined();
    expect(nextChaosEngine(2)).toBe(0);
    expect(nextChaosEngine(3)).toBe(0);
    expect(nextChaosEngine(4)).toBe(0);
  });

  it('synthesizes through the plugin against the direct entry point', () => {
    for (const plugin of chaosEngines()) {
      for (const slotCount of [1, 8, 32]) {
        const perm = shuffle(slotCount, slotCount * 13 + plugin.id);
        const input = {
          seed: 0x51ed + plugin.id,
          slotCount,
          perm,
          targetOut32: 0x12345678 + slotCount,
          salt: 0x9e37,
          ...(buildChaosPlans(0x51ed + plugin.id).get(plugin.id) === undefined
            ? {}
            : { plan: buildChaosPlans(0x51ed + plugin.id).get(plugin.id) }),
        } as const;
        expect(plugin.synthesize(input)).toEqual(
          synthesizeChaosHopOrder(
            plugin.id,
            slotCount,
            perm,
            input.targetOut32,
            input.salt,
            input.seed,
            input.plan,
          ),
        );
      }
    }
  });

  it('enforces the registered slot limits', () => {
    for (const plugin of chaosEngines()) {
      const limit = plugin.capabilities.maxSlots;
      expect(plugin.supports(limit)).toBe(true);
      expect(plugin.supports(limit + 1)).toBe(false);
    }
  });

  it('matches the emitted _ch arm for every registered engine', () => {
    for (const plugin of chaosEngines()) {
      const plans = buildChaosPlans(7 + plugin.id);
      const plan = plans.get(plugin.id);
      const emitted = compileChaos([plugin.id], plans);
      const limit = plugin.capabilities.maxSlots;
      for (const slotCount of [1, 8, 32, limit]) {
        const perm = shuffle(slotCount, slotCount + plugin.id * 97);
        const salt = 0x1234;
        const hop = plugin.synthesize({
          seed: 7 + plugin.id,
          slotCount,
          perm,
          targetOut32: ((1 << 16) | 0) >>> 0,
          salt,
          ...(plan === undefined ? {} : { plan }),
        });
        expect(hop).not.toBeNull();
        const ready = hop!;
        for (const kind of ['array', 'int', 'float'] as const) {
          const slots = slotsOf(kind, slotCount);
          const expected = runChaosHop(
            plugin.id,
            slots,
            ready.ticket,
            salt,
            ready.prog,
            plan,
          );
          const actual = emitted(plugin.id, slots, ready.ticket, salt, ready.prog);
          expect(actual.s).toEqual(expected.slots);
          expect(actual.s).toBeInstanceOf(
            kind === 'int' ? Int32Array : kind === 'float' ? Float64Array : Array,
          );
          expect(actual.o).toBe(expected.out32);
        }
        expect(plugin.run(slotsOf('array', slotCount), 123, ready.prog, plan)).toEqual(
          runChaosEngine(plugin.id, slotsOf('array', slotCount), 123, ready.prog, plan),
        );
      }
    }
  });

  it('emits every arm once when several engines are present', () => {
    const plans = buildChaosPlans(0);
    const lines = emitChaosSupport([0, 1, 2, 3, 4], { seed: 0, plans }).join('\n');
    expect(lines).toContain('if (en === 0)');
    expect(lines).toContain('else if (en === 1)');
    expect(lines).toContain('else if (en === 2)');
    expect(lines).toContain('else if (en === 3)');
    expect(lines).toContain('else if (en === 4)');
    expect(() => compileChaos([0, 1, 2, 3, 4], plans)).not.toThrow();
  });
});
