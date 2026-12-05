import { compileRegisterModule, type RegisterCompilation } from '../arch/register/compiler.js';
import { validateRegisterProgram } from '../arch/register/validator.js';
import { partitionModule } from '../graph/partition.js';
import type { MeshModuleGraph } from '../graph/types.js';
import type { ModuleIR } from '../ir/types.js';
import { chaosEngineFor } from '../runtime/chaos/registry.js';
import type { ChaosEngineId } from '../runtime/types.js';
import { findCompiledEntangleCandidates, type EntangleCandidate } from './entangle.js';
import {
  CHAOS_ASSIGNMENTS_METADATA,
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
  type PipelinePlugin,
} from './runner.js';
import type { BundleArtifact, RuntimeHooks } from './types.js';

/**
 * Register v2 pipeline entry (`V2-4a`, `docs/IR.md` §4.23).
 *
 * The graph stage runs before the architecture compiler, the artifact stage
 * after it, and runtime hooks are collected from the same ordered plugin list.
 * `V2-5b` lets the pipeline own the chaos plugin so boundary entanglement can
 * recompile once between pass A and pass B.
 */

export interface RegisterPipelineChaos {
  readonly seed: number;
  readonly maxHops: 1 | 3;
  readonly engines: readonly ChaosEngineId[];
  readonly budgetBytes: number;
  readonly plans?: ReadonlyMap<number, unknown>;
  /** Cold-boundary hijack needs a second compile pass (`V2-5b`). */
  readonly boundaryEntanglement?: boolean;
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
  /** Pipeline-owned chaos canopy, including the optional entangle pass (`V2-5b`). */
  readonly chaos?: RegisterPipelineChaos;
}

export interface RegisterPipelineResult {
  readonly compilation: RegisterCompilation;
  readonly graph: MeshModuleGraph;
  readonly hooks: readonly RuntimeHooks[];
  /** Chaos assignments from the chosen artifact pass (`V2-5b`). */
  readonly chaosAssignments?: readonly ChaosAssignmentRecord[];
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

function collectRemoveOps(
  assignments: readonly ChaosAssignmentRecord[] | undefined,
  candidates: ReadonlyMap<number, ReadonlyMap<number, EntangleCandidate>>,
): ReadonlyMap<number, ReadonlyMap<number, ReadonlySet<number>>> {
  const byFunction = new Map<number, Map<number, Set<number>>>();
  for (const assignment of assignments ?? []) {
    const lastEngine = assignment.engines[assignment.engines.length - 1];
    if (lastEngine === undefined) continue;
    if (chaosEngineFor(lastEngine)?.capabilities.supportsEntanglement !== true) continue;
    const candidate = candidates.get(assignment.fnId)?.get(assignment.blockId);
    if (candidate === undefined) continue;
    let byBlock = byFunction.get(assignment.fnId);
    if (byBlock === undefined) {
      byBlock = new Map();
      byFunction.set(assignment.fnId, byBlock);
    }
    byBlock.set(assignment.blockId, new Set(candidate.opIndices));
  }
  return byFunction;
}

function removeGraphOps(
  graph: MeshModuleGraph,
  removeOps: ReadonlyMap<number, ReadonlyMap<number, ReadonlySet<number>>>,
): MeshModuleGraph {
  return {
    ...graph,
    functions: graph.functions.map((fn) => {
      const perBlock = removeOps.get(fn.fnId);
      if (perBlock === undefined) return fn;
      return {
        ...fn,
        nodes: fn.nodes.map((node) => ({
          ...node,
          blocks: node.blocks.map((block, local) => {
            const original = node.sourceBlockIds[local];
            const remove = original === undefined ? undefined : perBlock.get(original);
            if (remove === undefined) return block;
            return { ...block, ops: block.ops.filter((_op, index) => !remove.has(index)) };
          }),
        })),
      };
    }),
  };
}

function reproduces(
  passA: readonly ChaosAssignmentRecord[] | undefined,
  passB: readonly ChaosAssignmentRecord[] | undefined,
): boolean {
  if (passA === undefined || passB === undefined || passA.length !== passB.length) return false;
  const byKey = new Map(passB.map((entry) => [entry.edgeKey, entry.engines.join(',')]));
  return passA.every((entry) => byKey.get(entry.edgeKey) === entry.engines.join(','));
}

export function runRegisterPipeline(
  module: ModuleIR,
  recipe: PipelineRecipe,
  options: RegisterPipelineOptions = {},
): RegisterPipelineResult {
  const seed = options.seed ?? 0;
  const nodeCount = options.nodeCount ?? recipe.nodeCount;
  const partitioned = partitionModule(module, { seed, nodeCount });
  const basePlugins = [...(options.plugins ?? []), ...builtinPlugins(recipe)];
  const context = compileContext(partitioned, seed);
  const graph = runGraphStage(partitioned, orderPlugins(basePlugins), {}, context);
  const dynamicSuperops =
    graph.metadata.get(DYNAMIC_SUPEROPS_METADATA) === true || recipe.dynamicSuperops;
  const compileOptions = {
    seed,
    fuse: recipe.fuse,
    dynamicSuperops,
    slotPermutation: options.slotPermutation === true,
    engines: options.engines === true,
  };

  let compilation = compileRegisterModule(graph, compileOptions);
  let chosenGraph = graph;
  let chosenOrder = orderPlugins(basePlugins);
  let chosenArtifact = artifactOf(compilation);
  let fallback:
    | {
        readonly compilation: RegisterCompilation;
        readonly graph: MeshModuleGraph;
        readonly order: readonly PipelinePlugin[];
        readonly artifact: BundleArtifact;
      }
    | undefined;

  if (options.chaos !== undefined) {
    const chaos = options.chaos;
    const candidates =
      chaos.boundaryEntanglement === true
        ? findCompiledEntangleCandidates(
            graph,
            compilation.program,
            compilation.program.superops ?? [],
          )
        : undefined;
    const passA = chaosCanopyPlugin({
      ...chaos,
      ...(candidates === undefined ? {} : { candidates }),
    });
    const orderA = orderPlugins([...basePlugins, passA]);
    const artifactA = runArtifactStage(artifactOf(compilation), orderA, {}, context);
    const assignmentsA = assignmentsOf(artifactA);
    const removeOps =
      candidates === undefined
        ? new Map()
        : collectRemoveOps(assignmentsA, candidates);

    if (removeOps.size === 0) {
      chosenOrder = orderA;
      chosenArtifact = artifactA;
    } else {
      const graphB = removeGraphOps(graph, removeOps);
      const compilationB = compileRegisterModule(graphB, compileOptions);
      const forcedEdgeEngines = new Map(
        (assignmentsA ?? []).map((entry) => [entry.edgeKey, entry.engines]),
      );
      const passB = chaosCanopyPlugin({
        ...chaos,
        candidates: candidates!,
        attachHijacks: true,
        forcedEdgeEngines,
      });
      const orderB = orderPlugins([...basePlugins, passB]);
      const artifactB = runArtifactStage(artifactOf(compilationB), orderB, {}, context);
      if (reproduces(assignmentsA, assignmentsOf(artifactB))) {
        fallback = { compilation, graph, order: orderA, artifact: artifactA };
        compilation = compilationB;
        chosenGraph = graphB;
        chosenOrder = orderB;
        chosenArtifact = artifactB;
      } else {
        chosenOrder = orderA;
        chosenArtifact = artifactA;
      }
    }
  } else {
    chosenArtifact = runArtifactStage(chosenArtifact, chosenOrder, {}, context);
  }

  let finalProgram = chosenArtifact.program ?? compilation.program;
  let issues = validateRegisterProgram(finalProgram);
  if (issues.length > 0 && fallback !== undefined) {
    compilation = fallback.compilation;
    chosenGraph = fallback.graph;
    chosenOrder = fallback.order;
    chosenArtifact = fallback.artifact;
    finalProgram = chosenArtifact.program ?? compilation.program;
    issues = validateRegisterProgram(finalProgram);
  }
  if (issues.length > 0) {
    const first = issues[0]!;
    throw new Error(
      `register pipeline produced invalid bytecode: ${first.code} at fn ${String(first.fnId)} pc ${String(first.pc)} (${first.message})`,
    );
  }

  const hooks = collectRuntimeHooks(chosenOrder, {}, chosenArtifact);
  const chaosAssignments = assignmentsOf(chosenArtifact);
  return {
    compilation: {
      ...compilation,
      program: chosenArtifact.program ?? compilation.program,
    },
    graph: chosenGraph,
    hooks,
    ...(chaosAssignments === undefined ? {} : { chaosAssignments }),
  };
}
