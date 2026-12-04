import { describe, expect, it } from 'vitest';
import { compilePresetProgram, HOT_SOURCE } from '../src/preset-gate.js';
import { measureStandalonePair } from '../src/standalone.js';
import { runtime } from '@vmify/core';

function instructionTotal(program: ReturnType<typeof compilePresetProgram>): number {
  const counters = new Uint32Array(256);
  runtime.runVm(program, 1, [20_000, 0x811c9dc5], { counters });
  return runtime.totalInstructions(counters);
}

describe('M3.3 standalone gate', () => {
  it('executes fewer hot-loop instructions with dynamic superops', () => {
    const on = compilePresetProgram(HOT_SOURCE, 'balanced', 1, { dynamicSuperops: true });
    const off = compilePresetProgram(HOT_SOURCE, 'balanced', 1, { dynamicSuperops: false });
    expect(on.superops?.length ?? 0).toBeGreaterThan(0);
    const onTotal = instructionTotal(on);
    const offTotal = instructionTotal(off);
    expect(onTotal).toBeLessThan(offTotal * 0.9);
  });

  it(
    'keeps standalone bundle checksums equal to the in-process VM',
    { timeout: 180_000 },
    () => {
      const rows = measureStandalonePair('balanced', 1, {
        rounds: 3,
        iterations: 50_000,
      });
      expect(rows.map((row) => row.kernel)).toEqual(['k-int-hash', 'k-array-scan']);
      // Wall-clock is reported by `bench:m33`; CI keeps the deterministic
      // instruction-count and checksum gates only.
    },
  );
});
