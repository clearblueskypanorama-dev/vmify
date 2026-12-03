import { describe, expect, it } from 'vitest';
import { buildEngineMaps, ISA_ENGINE_IDS, ISA_TABLE_SIZE } from '../src/isa/maps.js';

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
});
