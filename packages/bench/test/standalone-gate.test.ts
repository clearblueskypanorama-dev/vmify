import { describe, expect, it } from 'vitest';
import { compilePresetProgram, HOT_SOURCE } from '../src/preset-gate.js';
import {
  counterRunner,
  emitPresetBundle,
  instructionTotal,
  type PresetProgram,
} from '../src/preset-runtime.js';
import { measureStandalonePair, measureStandalonePreset } from '../src/standalone.js';

function executedInstructions(built: PresetProgram): number {
  const runner = counterRunner(
    emitPresetBundle(built, 1, { runtimeFnName: '__gate_count', counters: true }),
    '__gate_count',
  );
  runner(1, [20_000, 0x811c9dc5], undefined, {});
  return instructionTotal(runner.counters());
}

describe('M3.3 standalone gate', () => {
  it('executes fewer hot-loop instructions with dynamic superops', () => {
    const on = compilePresetProgram(HOT_SOURCE, 'balanced', 1, { dynamicSuperops: true });
    const off = compilePresetProgram(HOT_SOURCE, 'balanced', 1, { dynamicSuperops: false });
    expect(on.program.superops?.length ?? 0).toBeGreaterThan(0);
    const onTotal = executedInstructions(on);
    const offTotal = executedInstructions(off);
    expect(onTotal).toBeLessThan(offTotal * 0.9);
  });

  it(
    'keeps balanced and hardened standalone bundle checksums equal to the in-process VM',
    { timeout: 180_000 },
    () => {
      const rows = measureStandalonePair('balanced', 1, {
        rounds: 3,
        iterations: 50_000,
      });
      expect(rows.map((row) => row.kernel)).toEqual(['k-int-hash', 'k-array-scan']);

      const hardened = measureStandalonePreset('hardened', 1, {
        rounds: 3,
        iterations: 10_000,
      });
      expect(hardened.map((row) => row.kernel)).toEqual(['k-int-hash', 'k-array-scan']);
      for (const row of hardened) {
        expect(row.instructions).toBeGreaterThan(10_000);
        expect(row.nsPerOp).toBeCloseTo((row.medianMs * 1_000_000) / row.instructions, 6);
      }
    },
  );
});
