import type { ObfuscatePreset } from '../options.js';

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

const HARDENED_RECIPE: PipelineRecipe = {
  version: 'v2',
  nodeCount: 4,
  fuse: true,
  dynamicSuperops: true,
  slotPermutation: true,
  engines: true,
  chaos: true,
};

/**
 * Returns the v2 recipe for a preset.
 *
 * `V2-6a` removes the `fast` packed exception: every preset and packaging uses
 * the register pipeline, and the packed codec now wraps v2 bytecode.
 */
export function v2PipelineRecipe(preset: ObfuscatePreset): PipelineRecipe {
  if (preset === 'fast') return FAST_RECIPE;
  if (preset === 'balanced') return BALANCED_RECIPE;
  return HARDENED_RECIPE;
}
