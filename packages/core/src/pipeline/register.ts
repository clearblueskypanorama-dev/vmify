import { compileRegisterModule, type RegisterCompilation } from '../arch/register/compiler.js';
import { partitionModule } from '../graph/partition.js';
import type { MeshModuleGraph } from '../graph/types.js';
import type { ModuleIR } from '../ir/types.js';
import type { PipelineRecipe } from './presets.js';
import {
  collectRuntimeHooks,
  compileContext,
  orderPlugins,
  runArtifactStage,
  runGraphStage,
  type PipelinePlugin,
} from './runner.js';
import type { BundleArtifact, FeaturePlugin, RuntimeHooks } from './types.js';

/**
 * Register v2 pipeline entry (`V2-4a`, `docs/IR.md` §4.23).
 *
 * The graph stage runs before the architecture compiler, the artifact stage
 * after it, and runtime hooks are collected from the same ordered plugin list.
 * V2-4a only consumes hook and metadata transforms; node payload rewrites land
 * with the ISA/packed work so this module never silently drops one.
 */

export const DYNAMIC_SUPEROPS_METADATA = 'register.dynamicSuperops';

/** Graph-stage plugin that asks the register compiler to mine superops. */
export function dynamicSuperopsPlugin(): FeaturePlugin<void> {
  return {
    id: 'register-dynamic-superops',
    transformGraph(graph) {
      const metadata = new Map(graph.metadata);
      metadata.set(DYNAMIC_SUPEROPS_METADATA, true);
      return { ...graph, metadata };
    },
  };
}

export interface RegisterPipelineOptions {
  readonly seed?: number;
  readonly plugins?: readonly PipelinePlugin[];
  /** Internal mesh cap; public recipes stay at their preset value until V2-4d. */
  readonly nodeCount?: number;
  /** Apply each node's graph `slotLayout` as `π_k` (`V2-4b`). */
  readonly slotPermutation?: boolean;
  /** Record archetype engines for per-engine ISA dispatch (`V2-4c`). */
  readonly engines?: boolean;
}

export interface RegisterPipelineResult {
  readonly compilation: RegisterCompilation;
  readonly graph: MeshModuleGraph;
  readonly hooks: readonly RuntimeHooks[];
}

function builtinPlugins(recipe: PipelineRecipe): PipelinePlugin[] {
  return recipe.dynamicSuperops ? [dynamicSuperopsPlugin() as PipelinePlugin] : [];
}

export function runRegisterPipeline(
  module: ModuleIR,
  recipe: PipelineRecipe,
  options: RegisterPipelineOptions = {},
): RegisterPipelineResult {
  const seed = options.seed ?? 0;
  const nodeCount = options.nodeCount ?? recipe.nodeCount;
  const partitioned = partitionModule(module, { seed, nodeCount });
  const ordered = orderPlugins([...(options.plugins ?? []), ...builtinPlugins(recipe)]);
  const context = compileContext(partitioned, seed);
  const graph = runGraphStage(partitioned, ordered, {}, context);
  const dynamicSuperops =
    graph.metadata.get(DYNAMIC_SUPEROPS_METADATA) === true || recipe.dynamicSuperops;
  const compilation = compileRegisterModule(graph, {
    seed,
    fuse: recipe.fuse,
    dynamicSuperops,
    slotPermutation: options.slotPermutation === true,
    engines: options.engines === true,
  });
  const artifact: BundleArtifact = {
    nodes: compilation.functions.flatMap((fn) => fn.nodes),
    superops: compilation.program.superops ?? [],
    metadata: new Map(),
    program: compilation.program,
  };
  const transformed = runArtifactStage(artifact, ordered, {}, context);
  if (transformed.nodes !== artifact.nodes) {
    throw new RangeError(
      'artifact plugins must rewrite `program`; node-array replacement is not supported',
    );
  }
  const hooks = collectRuntimeHooks(ordered, {}, transformed);
  return {
    compilation: {
      ...compilation,
      program: transformed.program ?? compilation.program,
    },
    graph,
    hooks,
  };
}
