import type { MeshProfile } from '../mesh/profile.js';
import type { PipelinePlugin } from '../pipeline/runner.js';
import { DEFAULT_MAX_RESIDENT_NODES } from '../runtime/pool.js';
import { asyncHopPlugin } from './async-hop/index.js';
import { handlerMbaPlugin } from './handler-mba/index.js';
import { integritySealPlugin } from './integrity-seal/index.js';
import { keyBlindingPlugin } from './key-blinding/index.js';
import { nodePoolPlugin } from './node-pool/index.js';
import { perCallLutPlugin } from './per-call-lut/index.js';
import { runtimeSynthesisPlugin } from './runtime-synthesis/index.js';
import { syncFiberPlugin } from './sync-fiber/index.js';

/**
 * Maps a resolved mesh profile to the vertical feature plugins (`V2-8f`).
 *
 * The registry is the single place that knows which profile flags enable which
 * feature. Plugin dependencies (`per-call-lut` → `key-blinding`,
 * `node-pool` → `integrity-seal`) stay declarative so the deterministic runner
 * owns the final order.
 */
export function builtinFeaturePlugins(
  profile: MeshProfile,
  seed: number,
): readonly PipelinePlugin[] {
  const plugins: PipelinePlugin[] = [];
  if (profile.keyBlinding) {
    plugins.push(
      keyBlindingPlugin({
        mode: profile.keyBlindingMode,
        seed,
        perCall: profile.perCallDecode,
        recordConst: profile.constRecord,
        zeroIntrinsicCore: profile.zeroIntrinsicCore,
      }),
    );
  }
  if (profile.perCallDecode) {
    plugins.push(
      perCallLutPlugin({
        mode: profile.keyBlindingMode,
        seed,
        zeroIntrinsicCore: profile.zeroIntrinsicCore,
      }),
    );
  }
  if (profile.seal) {
    plugins.push(
      integritySealPlugin({
        tamper: profile.tamperResponse,
        seal: true,
        rolling: profile.rollingFetch && profile.entangledCanopy,
      }),
    );
    plugins.push(
      nodePoolPlugin({
        seal: true,
        tamper: profile.tamperResponse,
        rolling: profile.rollingFetch && profile.entangledCanopy,
        maxResidentNodes: DEFAULT_MAX_RESIDENT_NODES,
      }),
    );
  }
  if (profile.handlerMba) {
    plugins.push(handlerMbaPlugin({ seed }));
  }
  if (profile.runtimeSynthesis) {
    plugins.push(
      runtimeSynthesisPlugin({
        seed,
        handlerMba: profile.handlerMba,
      }),
    );
  }
  if (profile.fiberInterleaving) {
    plugins.push(
      syncFiberPlugin({
        seed,
        budget: profile.fiberSliceBudget,
        ratio: profile.decoyRatio,
        reversibleDecoys: profile.reversibleFiberDecoys,
      }),
    );
  }
  if (profile.asyncMeshHopping) {
    plugins.push(
      asyncHopPlugin({
        seed,
        budget: profile.asyncHopBudget,
        allowPrelude: profile.allowPreludeHop,
      }),
    );
  }
  return plugins;
}
