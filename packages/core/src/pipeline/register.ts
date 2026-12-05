import { compileRegisterModule, type RegisterCompilation } from '../arch/register/compiler.js';
import { validateRegisterProgram } from '../arch/register/validator.js';
import { partitionModule } from '../graph/partition.js';
import type { MeshModuleGraph } from '../graph/types.js';
import type { ModuleIR } from '../ir/types.js';
import type { ChaosEngineId } from '../runtime/types.js';
import {
  CHAOS_ASSIGNMENTS_METADATA,
  CHAOS_FALLBACK_METADATA,
  chaosCanopyPlugin,
  type ChaosAssignmentRecord,
} from '../features/chaos-canopy/index.js';
import {
  DYNAMIC_SUPEROPS_METADATA,
  dynamicSuperopsPlugin,
} from '../features/dynamic-superops/index.js';
export {
  DYNAMIC_SUPEROPS_METADATA,
  dynamicSuperopsPlugin,
} from '../features/dynamic-superops/index.js';
import type { PipelineRecipe } from './presets.js';
import {
  collectRuntimeHooks,
  compileContext,
  orderPlugins,
  runArtifactStage,
  runGraphStage,
  validatePluginOptions,
  type PipelinePlugin,
} from './runner.js';
import type { BundleArtifact, RuntimeHooks } from './types.js';

/**
 * Register v2 pipeline entry (`V2-4a`, `docs/IR.md` §4.23).
 *
 * Graph plugins run before the architecture compiler, artifact plugins after
 * it, and runtime hooks are collected from the same ordered list. `V2-7.3`
 * moves chaos planning into the graph stage so a function is assembled once;
 * the recompile path only survives as a fallback when a pre-validated hijack
 * still fails the byte budget.
 */

export interface RegisterPipelineChaos {
  readonly seed: number;
  readonly maxHops: 1 | 3;
  readonly engines: readonly ChaosEngineId[];
  readonly budgetBytes: number;
  readonly plans?: ReadonlyMap<number, unknown>;
  /** Cold-boundary hijack pass (`V2-5b`). */
  readonly boundaryEntanglement?: boolean;
  /** Emit the 2-lane key output for Rolling Fetch (`V2-8c`). */
  readonly rollingFetch?: boolean;
  /** Encode eligible hot-node slots at chaos boundaries (`V2-8d`). */
  readonly hotLoopDomainEncode?: boolean;
}

export interface RegisterPipelineOptions {
  readonly seed?: number;
  readonly plugins?: readonly PipelinePlugin[];
  /** Built-in vertical feature plugins selected from the profile (`V2-8f`). */
  readonly featurePlugins?: readonly PipelinePlugin[];
  /** Internal mesh cap; public recipes stay at their preset value until V2-4d. */
  readonly nodeCount?: number;
  /** Apply each node's graph `slotLayout` as `π_k` (`V2-4b`). */
  readonly slotPermutation?: boolean;
  /** Record archetype engines for per-engine ISA dispatch (`V2-4c`). */
  readonly engines?: boolean;
  /** Fold cold semantic templates (`V2-8b-2`). */
  readonly coldSuperops?: boolean;
  /** Attach Tier 1 quiescent slot lists for reversible fiber decoys (`V2-8e`). */
  readonly reversibleFiberDecoys?: boolean;
  /** Pipeline-owned chaos canopy. */
  readonly chaos?: RegisterPipelineChaos;
  /** Shuffle non-hot node engines to hide archetype roles (`V2-8a`). */
  readonly roleBlindMixing?: boolean;
  /** Thermal mixed partition with seeded multi-hot engines (`V2-8b-3a`). */
  readonly thermalPartition?: boolean;
  /** Engine pool size for the thermal partition (`V2-8b-3b`). */
  readonly engineCount?: number;
  /** Per-plugin options keyed by `FeaturePlugin.id`. */
  readonly pluginOptions?: Readonly<Record<string, unknown>>;
}

export interface RegisterPipelineResult {
  readonly compilation: RegisterCompilation;
  readonly graph: MeshModuleGraph;
  readonly hooks: readonly RuntimeHooks[];
  readonly chaosAssignments?: readonly ChaosAssignmentRecord[];
  /** Engines that own at least one hot node (`V2-8b-3b`). */
  readonly hotEngines: readonly number[];
}

function builtinPlugins(recipe: PipelineRecipe): PipelinePlugin[] {
  return recipe.dynamicSuperops ? [dynamicSuperopsPlugin() as PipelinePlugin] : [];
}

function artifactOf(compilation: RegisterCompilation): BundleArtifact {
  return {
    nodes: compilation.functions.flatMap((fn) => fn.nodes),
    superops: compilation.program.superops ?? [],
    metadata: new Map(),
    program: compilation.program,
  };
}

function assignmentsOf(artifact: BundleArtifact): readonly ChaosAssignmentRecord[] | undefined {
  return artifact.metadata.get(CHAOS_ASSIGNMENTS_METADATA) as
    | readonly ChaosAssignmentRecord[]
    | undefined;
}

function needsFallback(artifact: BundleArtifact): boolean {
  return artifact.metadata.get(CHAOS_FALLBACK_METADATA) === true;
}

export function runRegisterPipeline(
  module: ModuleIR,
  recipe: PipelineRecipe,
  options: RegisterPipelineOptions = {},
): RegisterPipelineResult {
  const seed = options.seed ?? 0;
  const nodeCount = options.nodeCount ?? recipe.nodeCount;
  const partitioned = partitionModule(module, {
    seed,
    nodeCount,
    ...(options.roleBlindMixing === true ? { roleBlindMixing: true } : {}),
    ...(options.thermalPartition === true ? { thermalPartition: true } : {}),
    ...(options.engineCount === undefined ? {} : { engineCount: options.engineCount }),
  });
  const userPlugins: PipelinePlugin[] = [
    ...(options.featurePlugins ?? []),
    ...(options.plugins ?? []),
    ...builtinPlugins(recipe),
  ];
  const builtinChaos =
    options.chaos !== undefined && !userPlugins.some((plugin) => plugin.id === 'chaos-canopy');
  const chaosPlugin = builtinChaos ? chaosCanopyPlugin(options.chaos!) : undefined;
  const plugins = chaosPlugin === undefined ? userPlugins : [...userPlugins, chaosPlugin];
  const context = compileContext(partitioned, seed);
  const order = orderPlugins(plugins);
  const pluginOptions = options.pluginOptions ?? {};
  validatePluginOptions(plugins, pluginOptions, new Set(plugins.map((plugin) => plugin.id)));
  const graph = runGraphStage(partitioned, order, pluginOptions, context);
  const dynamicSuperops =
    graph.metadata.get(DYNAMIC_SUPEROPS_METADATA) === true || recipe.dynamicSuperops;
  const compileOptions = {
    seed,
    fuse: recipe.fuse,
    dynamicSuperops,
    coldSuperops: options.coldSuperops === true,
    slotPermutation: options.slotPermutation === true,
    engines: options.engines === true,
    decoySlots: options.reversibleFiberDecoys === true,
  };

  let compilation = compileRegisterModule(graph, compileOptions);
  let chosenGraph = graph;
  let chosenOrder = order;
  let chosenArtifact = runArtifactStage(
    artifactOf(compilation),
    order,
    pluginOptions,
    context,
  );

  if (
    builtinChaos &&
    options.chaos?.boundaryEntanglement === true &&
    needsFallback(chosenArtifact)
  ) {
    // A hijacked edge still failed synthesis/budget after removal. Recompile
    // from the partitioned graph without entanglement so the function keeps its
    // plain trailing ops and MESH_JUMP layout.
    const fallbackPlugin = chaosCanopyPlugin({
      ...options.chaos,
      boundaryEntanglement: false,
    });
    const fallbackOrder = orderPlugins([...userPlugins, fallbackPlugin]);
    const fallbackContext = compileContext(partitioned, seed);
    const fallbackGraph = runGraphStage(
      partitioned,
      fallbackOrder,
      pluginOptions,
      fallbackContext,
    );
    const fallbackCompilation = compileRegisterModule(fallbackGraph, compileOptions);
    const fallbackArtifact = runArtifactStage(
      artifactOf(fallbackCompilation),
      fallbackOrder,
      pluginOptions,
      fallbackContext,
    );
    if (needsFallback(fallbackArtifact)) {
      throw new Error('register pipeline: chaos fallback still requires a recompile');
    }
    compilation = fallbackCompilation;
    chosenGraph = fallbackGraph;
    chosenOrder = fallbackOrder;
    chosenArtifact = fallbackArtifact;
  }

  let finalProgram = chosenArtifact.program ?? compilation.program;
  const issues = validateRegisterProgram(finalProgram);
  if (issues.length > 0) {
    const first = issues[0]!;
    throw new Error(
      `register pipeline produced invalid bytecode: ${first.code} at fn ${String(first.fnId)} pc ${String(first.pc)} (${first.message})`,
    );
  }

  const hooks = collectRuntimeHooks(chosenOrder, pluginOptions, chosenArtifact);
  const chaosAssignments = assignmentsOf(chosenArtifact);
  const hotEngines = options.thermalPartition === true
    ? [...new Set(chosenGraph.functions.flatMap((fn) =>
        fn.nodes.filter((node) => node.isHot).map((node) => node.engineVariant),
      ))].sort((left, right) => left - right)
    : [];
  return {
    compilation: {
      ...compilation,
      program: chosenArtifact.program ?? compilation.program,
    },
    graph: chosenGraph,
    hooks,
    hotEngines,
    ...(chaosAssignments === undefined ? {} : { chaosAssignments }),
  };
}
