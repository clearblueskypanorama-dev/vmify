import type { ObfuscatePreset, Packaging } from '../options.js';

/**
 * Declarative v2 pipeline recipes (`V2-3b-2`, `docs/IR.md` §4.22).
 *
 * `packages/core/src/mesh/profile.ts` decides *which* features run; this table
 * decides *how the bundle is built*. The two stay separate so a preset change
 * does not silently move code onto a different emitter.
 */

export type PipelineVersion = 'legacy' | 'v2';

export interface PipelineRecipe {
  readonly version: 'v2';
  /** Logical node partition; `1` keeps the register runtime mesh-free. */
  readonly nodeCount: 1;
  readonly fuse: boolean;
  readonly dynamicSuperops: boolean;
}

/**
 * Rollback switch for the `fast` cutover. `balanced`/`hardened` join the v2
 * pipeline in `V2-4`/`V2-5`, so only `fast` has a recipe here.
 */
export const PIPELINE_VERSION: PipelineVersion = 'v2';

const FAST_RECIPE: PipelineRecipe = {
  version: 'v2',
  nodeCount: 1,
  fuse: true,
  dynamicSuperops: false,
};

/**
 * Returns the v2 recipe for a request, or `undefined` when the v1 code path has
 * to serve it.
 *
 * `packed` output stays on the v1 payload codec until `V2-5`; the register
 * runtime emits logical programs only. `fast` also ignores `nodeCount`: the
 * single-node recipe is what the `V2-3b-1` emitter accepts.
 */
export function v2PipelineRecipe(
  preset: ObfuscatePreset,
  packaging: Packaging,
): PipelineRecipe | undefined {
  if (PIPELINE_VERSION !== 'v2') return undefined;
  if (packaging !== 'literal') return undefined;
  return preset === 'fast' ? FAST_RECIPE : undefined;
}
