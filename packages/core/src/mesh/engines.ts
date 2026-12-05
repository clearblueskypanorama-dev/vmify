import type { ModuleIR } from '../ir/types.js';
import { createSeededPrng } from '../mutation/prng.js';
import { deriveSubSeed } from '../mutation/seed.js';
import { planMeshFunction } from './partition.js';

/**
 * Adaptive engine pool sizing (`V2-8b-3b`).
 *
 * The pool is selected per module from the mesh shape instead of a fixed four
 * engines: hot components keep one engine each and every engine is expected to
 * own at least two nodes, which avoids sparse dispatchers that expose a node's
 * opcode set.
 */
export interface MeshShapeEstimate {
  readonly nodes: number;
  readonly hotRegions: number;
}

export interface ChooseEngineCountOptions {
  readonly maxEngines: number;
  readonly seed: number;
}

export interface ResolveEngineCountOptions {
  readonly engines: boolean;
  readonly thermal: boolean;
  readonly maxEngines: number;
  readonly seed: number;
  readonly nodeCount?: number;
}

export function estimateMeshShape(
  module: ModuleIR,
  options: { readonly nodeCount?: number; readonly seed?: number },
): MeshShapeEstimate {
  let nodes = 0;
  let hotRegions = 0;
  for (const fn of module.functions) {
    const plan = planMeshFunction(fn, {
      thermal: true,
      ...(options.nodeCount === undefined ? {} : { nodeCount: options.nodeCount }),
      ...(options.seed === undefined ? {} : { seed: options.seed }),
    });
    nodes += plan.nodeCount;
    const hotNodes = new Set<number>();
    for (const block of fn.blocks) {
      if (!block.isHotLoop) continue;
      hotNodes.add(plan.assignments.get(block.id)!);
    }
    hotRegions += hotNodes.size;
  }
  return { nodes, hotRegions };
}

export function chooseEngineCount(
  shape: MeshShapeEstimate,
  options: ChooseEngineCountOptions,
): number {
  if (shape.nodes <= 1) return 1;
  const maxByDensity = Math.max(2, Math.floor(shape.nodes / 2));
  const upper = Math.max(
    1,
    Math.min(Math.floor(options.maxEngines), maxByDensity),
  );
  if (upper <= 1) return 1;
  // Keep at least one engine per hot component, then add seeded headroom.
  const lower = Math.min(
    upper,
    Math.max(2, Math.min(shape.hotRegions, upper)),
  );
  const prng = createSeededPrng(deriveSubSeed(options.seed, 'engines:count'));
  return lower + prng.nextInt(upper - lower + 1);
}

export function resolveEngineCount(
  module: ModuleIR,
  options: ResolveEngineCountOptions,
): number {
  if (!options.engines) return 1;
  if (!options.thermal) return Math.max(1, Math.floor(options.maxEngines));
  return chooseEngineCount(
    estimateMeshShape(module, {
      ...(options.nodeCount === undefined ? {} : { nodeCount: options.nodeCount }),
      seed: options.seed,
    }),
    { maxEngines: options.maxEngines, seed: options.seed },
  );
}
