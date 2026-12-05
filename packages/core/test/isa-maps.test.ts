import { describe, expect, it } from 'vitest';
import { buildEngineMaps, ISA_ENGINE_IDS, ISA_TABLE_SIZE } from '../src/isa/maps.js';
import { Op, definitionOf } from '../src/isa/spec.js';

describe('ISA engine maps (M3.1a)', () => {
  it('builds one strict permutation per archetype engine', () => {
    const maps = buildEngineMaps(0x5eed);
    expect(maps).toHaveLength(ISA_ENGINE_IDS.length);
    for (const map of maps) {
      expect(map.enc).toHaveLength(ISA_TABLE_SIZE);
      expect(new Set(map.enc).size).toBe(ISA_TABLE_SIZE);
      for (let physical = 0; physical < ISA_TABLE_SIZE; physical++) {
        const logical = map.dec[physical]!;
        expect(map.enc[logical]).toBe(physical);
      }
    }
  });

  it('derives different tables per engine and seed deterministically', () => {
    const first = buildEngineMaps(1);
    const second = buildEngineMaps(1);
    const other = buildEngineMaps(2);
    expect(first.map((map) => map.enc)).toEqual(second.map((map) => map.enc));
    expect(first[0]!.enc).not.toEqual(first[1]!.enc);
    expect(first[0]!.enc).not.toEqual(other[0]!.enc);
  });

  it('sizes the pool from engineCount and keeps shared operand tables', () => {
    const maps = buildEngineMaps(0x5eed, {
      engineCount: 6,
      operandPermutation: true,
    });
    expect(maps).toHaveLength(6);
    for (const map of maps) {
      expect(map.enc).toHaveLength(ISA_TABLE_SIZE);
      expect(map.operandPerm).toBe(maps[0]!.operandPerm);
    }
    expect(maps[4]!.enc).not.toEqual(maps[0]!.enc);
    expect(buildEngineMaps(1, { engineCount: 1 })).toHaveLength(1);
  });
});

describe('operand permutation (V2-8b-1)', () => {
  it('is identity unless enabled', () => {
    for (const options of [
      {},
      { operandPermutation: false, mergedHandlers: true },
    ] as const) {
      const perm = buildEngineMaps(1, options)[0]!.operandPerm;
      for (let op = 0; op < ISA_TABLE_SIZE; op++) expect(perm[op]).toHaveLength(0);
    }
  });

  it('deranges every multi-operand opcode and shares one table across engines', () => {
    const maps = buildEngineMaps(0x5eed, { operandPermutation: true, mergedHandlers: true });
    const perm = maps[0]!.operandPerm;
    for (const map of maps) expect(map.operandPerm).toBe(perm);

    for (let op = 0; op < ISA_TABLE_SIZE; op++) {
      const definition = definitionOf(op);
      const slots = perm[op]!;
      if (definition === undefined || definition.operands.length < 2) {
        expect(slots).toHaveLength(0);
        continue;
      }
      expect([...slots].sort((left, right) => left - right)).toEqual(
        definition.operands.map((_, index) => index),
      );
      expect(slots.some((slot, index) => slot === index)).toBe(false);
    }
  });

  it('shares permutations by merge signature only for mergeable opcodes', () => {
    const merged = buildEngineMaps(1, {
      operandPermutation: true,
      mergedHandlers: true,
    })[0]!.operandPerm;
    expect(merged[Op.ADD_I32]).toBe(merged[Op.SUB_I32]);
    expect(merged[Op.CONST]).toBe(merged[Op.LOAD_GLOBAL]);
    expect(merged[Op.ADD_I32]).not.toBe(merged[Op.LOAD_IDX]);

    const split = buildEngineMaps(1, {
      operandPermutation: true,
      mergedHandlers: false,
    })[0]!.operandPerm;
    expect(split[Op.ADD_I32]).not.toBe(split[Op.SUB_I32]);
  });

  it('keeps single-operand opcodes and superop ids at identity', () => {
    const perm = buildEngineMaps(1, {
      operandPermutation: true,
      mergedHandlers: true,
    })[0]!.operandPerm;
    expect(perm[Op.RET]).toHaveLength(0);
    expect(perm[Op.JMP]).toHaveLength(0);
    expect(perm[Op.CONST]).not.toHaveLength(0);
    for (let op = 128; op < 128 + 16; op++) expect(perm[op]).toHaveLength(0);
  });

  it('is deterministic per seed and changes across seeds', () => {
    const first = buildEngineMaps(1, { operandPermutation: true })[0]!.operandPerm;
    const second = buildEngineMaps(1, { operandPermutation: true })[0]!.operandPerm;
    const other = buildEngineMaps(2, { operandPermutation: true })[0]!.operandPerm;
    expect(second).toEqual(first);
    expect(other).not.toEqual(first);
  });
});
