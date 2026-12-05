import { deriveSubSeed } from '../mutation/seed.js';
import type { MeshModuleGraph } from '../graph/types.js';
import type { EmitInt32Binary, ReadConst, RuntimeBuildContext } from '../js-ast/context.js';
import type {
  BundleArtifact,
  CompileContext,
  ConstEmitter,
  FeaturePlugin,
  RuntimeHooks,
  SlotAccess,
} from './types.js';

/**
 * Deterministic feature-plugin runner (`V2-3a`).
 *
 * Ordering is a pure function of the enabled plugin ids: `requires` edges are
 * hard dependencies, `runAfter` edges only apply when both plugins are enabled,
 * and the ready set is drained in id order so two runs with the same plugins
 * always produce the same stage order.
 */

export type PipelinePlugin = FeaturePlugin<unknown>;

export interface PluginOptions {
  readonly [pluginId: string]: unknown;
}

export interface CompileRun {
  readonly graph: MeshModuleGraph;
  readonly artifact: BundleArtifact;
  readonly hooks: readonly RuntimeHooks[];
}

function dependencyEdges(plugin: PipelinePlugin, byId: ReadonlyMap<string, PipelinePlugin>): string[] {
  const edges: string[] = [];
  for (const required of plugin.requires ?? []) {
    if (!byId.has(required)) {
      throw new RangeError(`plugin ${plugin.id} requires missing plugin ${required}`);
    }
    edges.push(required);
  }
  for (const after of plugin.runAfter ?? []) {
    if (byId.has(after)) edges.push(after);
  }
  return edges;
}

/** Topological order with a lexicographic tie-break over plugin ids. */
export function orderPlugins(plugins: readonly PipelinePlugin[]): readonly PipelinePlugin[] {
  const byId = new Map<string, PipelinePlugin>();
  for (const plugin of plugins) {
    if (byId.has(plugin.id)) {
      throw new RangeError(`plugin ${plugin.id} registered twice`);
    }
    byId.set(plugin.id, plugin);
  }

  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const plugin of plugins) indegree.set(plugin.id, 0);
  for (const plugin of plugins) {
    for (const dependency of dependencyEdges(plugin, byId)) {
      indegree.set(plugin.id, (indegree.get(plugin.id) ?? 0) + 1);
      const list = dependents.get(dependency);
      if (list === undefined) dependents.set(dependency, [plugin.id]);
      else list.push(plugin.id);
    }
  }

  const ready = plugins
    .map((plugin) => plugin.id)
    .filter((id) => indegree.get(id) === 0)
    .sort();
  const order: PipelinePlugin[] = [];
  while (ready.length > 0) {
    const id = ready.shift()!;
    order.push(byId.get(id)!);
    for (const dependent of dependents.get(id) ?? []) {
      const next = (indegree.get(dependent) ?? 0) - 1;
      indegree.set(dependent, next);
      if (next === 0) {
        ready.push(dependent);
        ready.sort();
      }
    }
  }

  if (order.length !== plugins.length) {
    const blocked = plugins
      .map((plugin) => plugin.id)
      .filter((id) => (indegree.get(id) ?? 0) > 0)
      .sort();
    throw new RangeError(`plugin dependency cycle: ${blocked.join(', ')}`);
  }
  return order;
}

export function validatePluginOptions(
  plugins: readonly PipelinePlugin[],
  options: PluginOptions,
  enabled: ReadonlySet<string>,
): void {
  for (const plugin of plugins) {
    plugin.validateOptions?.(options[plugin.id], enabled);
  }
}

export function compileContext(graph: MeshModuleGraph, seed: number): CompileContext {
  return {
    module: graph,
    seed,
    subSeed: (namespace) => deriveSubSeed(seed, namespace),
  };
}

/** Applies every graph-stage plugin in dependency order. */
export function runGraphStage(
  graph: MeshModuleGraph,
  plugins: readonly PipelinePlugin[],
  options: PluginOptions,
  ctx: CompileContext,
): MeshModuleGraph {
  let current = graph;
  for (const plugin of plugins) {
    if (plugin.transformGraph !== undefined) {
      current = plugin.transformGraph(current, options[plugin.id], ctx);
    }
  }
  return current;
}

/** Applies every artifact-stage plugin, then collects runtime hooks in order. */
export function runArtifactStage(
  artifact: BundleArtifact,
  plugins: readonly PipelinePlugin[],
  options: PluginOptions,
  ctx: CompileContext,
): BundleArtifact {
  let current = artifact;
  for (const plugin of plugins) {
    if (plugin.transformArtifact !== undefined) {
      current = plugin.transformArtifact(current, options[plugin.id], ctx);
    }
  }
  return current;
}

export function collectRuntimeHooks(
  plugins: readonly PipelinePlugin[],
  options: PluginOptions,
  artifact: BundleArtifact,
): readonly RuntimeHooks[] {
  const hooks: RuntimeHooks[] = [];
  for (const plugin of plugins) {
    if (plugin.createRuntimeHooks !== undefined) {
      hooks.push(plugin.createRuntimeHooks(options[plugin.id], artifact));
    }
  }
  return hooks;
}

/** Runs both stages in one call; the caller owns graph creation. */
export function runPipeline(
  graph: MeshModuleGraph,
  artifact: BundleArtifact,
  plugins: readonly PipelinePlugin[],
  options: PluginOptions,
  seed: number,
): CompileRun {
  const order = orderPlugins(plugins);
  const ctx = compileContext(graph, seed);
  validatePluginOptions(order, options, new Set(order.map((plugin) => plugin.id)));
  const transformedGraph = runGraphStage(graph, order, options, ctx);
  const transformedArtifact = runArtifactStage(artifact, order, options, ctx);
  return {
    graph: transformedGraph,
    artifact: transformedArtifact,
    hooks: collectRuntimeHooks(order, options, transformedArtifact),
  };
}

/**
 * Composes literal constant emitters. Each hook receives the previous chain, so
 * hooks listed later sit outermost (`V2-8f`).
 */
export function composeConstEmit(
  hooks: readonly RuntimeHooks[],
  base: ConstEmitter,
): ConstEmitter {
  let current = base;
  for (const hook of hooks) {
    if (hook.wrapConstEmit !== undefined) current = hook.wrapConstEmit(current);
  }
  return current;
}

/**
 * Composes constant-read interceptors. Each hook receives the previous chain,
 * so hooks listed later sit outermost and see the fully decorated expression.
 */
export function composeReadConst(
  hooks: readonly RuntimeHooks[],
  base: ReadConst,
): ReadConst {
  let current = base;
  for (const hook of hooks) {
    if (hook.wrapConstRead !== undefined) current = hook.wrapConstRead(current);
  }
  return current;
}

/** Composes Int32-binary interceptors; mirrors `composeReadConst` ordering. */
export function composeInt32Binary(
  hooks: readonly RuntimeHooks[],
  base: EmitInt32Binary,
  ctx: RuntimeBuildContext,
): EmitInt32Binary {
  let current: EmitInt32Binary = (op, lhs, rhs) => base(op, lhs, rhs);
  for (const hook of hooks) {
    if (hook.wrapInt32Binary !== undefined) {
      const previous = current;
      const next = hook.wrapInt32Binary((op, lhs, rhs) => previous(op, lhs, rhs));
      current = (op, lhs, rhs) => next(op, lhs, rhs, ctx);
    }
  }
  return current;
}

/** Composes slot observers; hooks listed later see the previous chain. */
export function composeSlotAccess(
  hooks: readonly RuntimeHooks[],
  base: SlotAccess,
): SlotAccess {
  let current = base;
  for (const hook of hooks) {
    if (hook.wrapSlotAccess !== undefined) current = hook.wrapSlotAccess(current);
  }
  return current;
}
