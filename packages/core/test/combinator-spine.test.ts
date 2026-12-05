import { describe, expect, it } from 'vitest';
import {
  MAX_REDUCTION_STEPS,
  encodeCombinatorSpine,
  reduceCombinatorGraph,
  runCombinatorSpine,
} from '../src/runtime/chaos/combinator.js';
import { runChaosHop, synthesizeChaosHop } from '../src/runtime/chaos/index.js';
import { emitChaosSupport } from '../src/runtime/codegen/chaos.js';
import { emitCombinatorSpineArm } from '../src/runtime/codegen/chaos-arms.js';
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

type EmittedChaos = (
  engine: number,
  slots: SlotFile,
  ticket: number,
  salt: number,
  prog: Uint8Array,
) => { s: SlotFile; o: number };

function compileChaos(): EmittedChaos {
  const lines = emitChaosSupport([3]);
  return new Function(
    `"use strict"; return (() => {\n${lines.join('\n')}\nreturn _$ch;\n})();`,
  )() as EmittedChaos;
}

describe('CombinatorSpine prototype gate (M3.2a)', () => {
  for (const length of [1, 2, 5, 17, 40]) {
    it(`reproduces layout and route (N=${String(length)})`, () => {
      const from = shuffle(length, 11 + length);
      const to = shuffle(length, 29 + length);
      const target = ((0x0123 << 16) | (0x45 + length)) >>> 0;
      const salt = 0xbeef;
      const hop = synthesizeChaosHop(3, length, from, to, target, salt, 0x51ed);
      expect(hop.prog[0]! | (hop.prog[1]! << 8)).toBeLessThanOrEqual(MAX_REDUCTION_STEPS);
      for (const kind of ['array', 'int', 'float'] as const) {
        const slots = slotsOf(kind, length);
        const result = runChaosHop(3, slots, hop.ticket, salt, hop.prog);
        expect(result.out32).toBe(target);
        expect(result.slots).toEqual(remapSlots(slots, from, to));
        expect(result.slots).toBeInstanceOf(
          kind === 'int' ? Int32Array : kind === 'float' ? Float64Array : Array,
        );
      }
    });
  }

  it('is deterministic per seed and varies the program across seeds', () => {
    const from = shuffle(16, 3);
    const to = shuffle(16, 9);
    const first = synthesizeChaosHop(3, 16, from, to, 0x12345678, 7, 11);
    const second = synthesizeChaosHop(3, 16, from, to, 0x12345678, 7, 11);
    const other = synthesizeChaosHop(3, 16, from, to, 0x12345678, 7, 12);
    expect(second.prog).toEqual(first.prog);
    expect(second.ticket).toBe(first.ticket);
    expect(other.prog).not.toEqual(first.prog);
  });

  it('changes the route when the salt is transplanted', () => {
    const hop = synthesizeChaosHop(3, 8, undefined, undefined, 0x12345678, 1, 7);
    const first = runChaosHop(3, slotsOf('array', 8), hop.ticket, 1, hop.prog);
    const second = runChaosHop(3, slotsOf('array', 8), hop.ticket, 2, hop.prog);
    expect(second.out32).not.toBe(first.out32);
  });

  it('bounds reduction steps and never throws on tampered programs', () => {
    const declared = new Uint8Array(2);
    declared[0] = 0xff;
    declared[1] = 0xff;
    expect(() => runCombinatorSpine(slotsOf('array', 8), 0, declared)).not.toThrow();

    let state = 0x9e3779b1;
    for (let trial = 0; trial < 200; trial++) {
      state = (Math.imul(state ^ (trial + 1), 0x01000193) >>> 0) || 1;
      const length = state % 64;
      const prog = new Uint8Array(length);
      for (let index = 0; index < length; index++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        prog[index] = state >>> 24;
      }
      expect(() => runCombinatorSpine(slotsOf('int', 8), state, prog)).not.toThrow();
    }
  });

  it('encodes an identity route without unbounded steps', () => {
    const prog = encodeCombinatorSpine(8, [0, 1, 2, 3, 4, 5, 6, 7], 5);
    const steps = prog[0]! | (prog[1]! << 8);
    expect(steps).toBeLessThan(16);
    expect(runCombinatorSpine(slotsOf('array', 8), 0, prog).slots).toEqual(
      slotsOf('array', 8),
    );
  });

  it('matches the emitted _ch arm for every slot kind', () => {
    const emitted = compileChaos();
    for (const length of [1, 5, 17, 40]) {
      const from = shuffle(length, 41 + length);
      const to = shuffle(length, 73 + length);
      const salt = 0x4321;
      const hop = synthesizeChaosHop(3, length, from, to, 0x0badf00d, salt, 3);
      for (const kind of ['array', 'int', 'float'] as const) {
        const slots = slotsOf(kind, length);
        const expected = runChaosHop(3, slots, hop.ticket, salt, hop.prog);
        const actual = emitted(3, slots, hop.ticket, salt, hop.prog);
        expect(actual.s).toEqual(expected.slots);
        expect(actual.s).toBeInstanceOf(
          kind === 'int' ? Int32Array : kind === 'float' ? Float64Array : Array,
        );
        expect(actual.o).toBe(expected.out32);
      }
    }
  });

  it('keeps the emitted arm free of per-step allocation primitives', () => {
    const arm = emitCombinatorSpineArm().join('\n');
    expect(arm).not.toContain('new ');
    expect(arm).not.toContain('Array');
    expect(arm).not.toContain('Map');
    expect(arm).not.toContain('.slice(');
  });

  it('performs genuine SKI+C/B graph reductions and halts within bounds up to N=256', () => {
    const from = shuffle(256, 97);
    const to = shuffle(256, 131);
    const target = 0x00020010;
    const salt = 0x1357;
    const hop = synthesizeChaosHop(3, 256, from, to, target, salt, 23);
    const reduced = reduceCombinatorGraph(hop.prog);
    expect(reduced.halted).toBe(true);
    expect(reduced.steps).toBeGreaterThan(250);
    expect(reduced.steps).toBeLessThanOrEqual(MAX_REDUCTION_STEPS);
    expect(reduced.heapUsed).toBeGreaterThan(250);
    const slots = slotsOf('int', 256);
    const result = runChaosHop(3, slots, hop.ticket, salt, hop.prog);
    expect(result.out32).toBe(target);
    expect(result.slots).toEqual(remapSlots(slots, from, to));
  });
});
