import { deriveSubSeed } from '../../mutation/seed.js';
import type { ChaosEngineId } from '../types.js';
import { chaosEngineFor, chaosEngines } from './registry.js';

/**
 * Builds the per-engine sidecar plans for one build (`D29`).
 *
 * Plans are deterministic from the build seed and never serialized; the
 * emitter captures them in `_ch` and `runVm` receives them through
 * `VmRunOptions.chaosPlans`. Static engines contribute nothing.
 */
export function buildChaosPlans(
  seed: number,
  engines?: readonly ChaosEngineId[],
): ReadonlyMap<number, unknown> {
  const plans = new Map<number, unknown>();
  const pool = engines ?? chaosEngines().map((plugin) => plugin.id);
  for (const id of pool) {
    const plugin = chaosEngineFor(id);
    if (plugin?.createBuildPlan === undefined) continue;
    plans.set(id, plugin.createBuildPlan(deriveSubSeed(seed, 'chaos-dag')));
  }
  return plans;
}
