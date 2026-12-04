import { describe, expect, it } from 'vitest';
import { mesh, runtime } from '@vmify/core';
import { createArrayScanInput } from '../src/kernels.js';
import { compilePresetProgram, HOT_SOURCE } from '../src/preset-gate.js';
import { standaloneBundle } from '../src/standalone.js';

const SEEDS = [1, 2, 3, 4, 5] as const;
const ITERATIONS = 20_000;

async function loadBundle(code: string): Promise<{
  run: (id: number, args: unknown[], thisValue: unknown, env: unknown) => unknown;
}> {
  const encoded = Buffer.from(code, 'utf8').toString('base64');
  const module = (await import(`data:text/javascript;base64,${encoded}`)) as {
    __vmify_run: (id: number, args: unknown[], thisValue: unknown, env: unknown) => unknown;
  };
  return { run: module.__vmify_run };
}

describe('M3.3 five-seed preset parity', () => {
  for (const preset of ['balanced', 'hardened'] as const) {
    it(
      `${preset}: standalone matches runVm for all seeds`,
      { timeout: 180_000 },
      async () => {
        for (const seed of SEEDS) {
          const profile = mesh.resolveMeshProfile(preset);
          const chaosPlans = runtime.buildChaosPlans(
            seed,
            profile.chaos.engines.map((name) => runtime.chaosEngineIdFor(name)),
          );
          const program = compilePresetProgram(HOT_SOURCE, preset, seed, {
            profile,
            chaosPlans,
            dynamicSuperops: true,
          });
          const expectedHash = runtime.runVm(program, 1, [ITERATIONS, 0x811c9dc5], { chaosPlans });
          const expectedScan = runtime.runVm(program, 2, [createArrayScanInput(ITERATIONS)], {
            chaosPlans,
          });
          const bundle = standaloneBundle(preset, seed);
          const { run } = await loadBundle(bundle);
          expect(run(1, [ITERATIONS, 0x811c9dc5], undefined, {}), `${preset} ${seed}`).toBe(
            expectedHash,
          );
          expect(run(2, [createArrayScanInput(ITERATIONS)], undefined, {}), `${preset} ${seed}`).toBe(
            expectedScan,
          );
          expect(standaloneBundle(preset, seed)).toBe(bundle);
        }
      },
    );
  }
});
