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
  readonly nodeCount: number;
  readonly fuse: boolean;
  readonly dynamicSuperops: boolean;
  readonly slotPermutation: boolean;
  readonly engines: boolean;
  readonly chaos: boolean;
}

/**
 * Rollback switch for the v2 cutover. `hardened` joins the pipeline in `V2-5`.
 */
export const PIPELINE_VERSION: PipelineVersion = 'v2';

const FAST_RECIPE: PipelineRecipe = {
  version: 'v2',
  nodeCount: 1,
  fuse: true,
  dynamicSuperops: false,
  slotPermutation: false,
  engines: false,
  chaos: false,
};

const BALANCED_RECIPE: PipelineRecipe = {
  version: 'v2',
  nodeCount: 3,
  fuse: true,
  dynamicSuperops: true,
  slotPermutation: true,
  engines: true,
  chaos: true,
};

/**
 * Returns the v2 recipe for a request, or `undefined` when the v1 code path has
 * to serve it.
 *
 * `fast` stays literal-only so the existing packed golden keeps its v1 codec.
 * `balanced` uses v2 for both literal and packed output after the `V2-4d-3`
 * cutover. `hardened` remains v1 until `V2-5`.
 */
export function v2PipelineRecipe(
  preset: ObfuscatePreset,
  packaging: Packaging,
): PipelineRecipe | undefined {
  if (PIPELINE_VERSION !== 'v2') return undefined;
  if (preset === 'fast') return packaging === 'literal' ? FAST_RECIPE : undefined;
  if (preset === 'balanced') return BALANCED_RECIPE;
  return undefined;
}
