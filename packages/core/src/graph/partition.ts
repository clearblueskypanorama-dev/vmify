import { contiguousWindowOf } from '../ir/spec.js';
import { terminatorTargets } from '../ir/loops.js';
import type { BasicBlock, FunctionIR, IrTerminator, ModuleIR } from '../ir/types.js';
import { validateIrModule } from '../ir/validate.js';
import { archetypeName } from '../mesh/archetypes.js';
import { planMeshFunction } from '../mesh/partition.js';
import { makePermutation } from '../mesh/permute.js';
import { deriveSubSeed } from '../mutation/seed.js';
import type {
  HijackedIrOp,
  MeshEdge,
  MeshFunctionGraph,
  MeshModuleGraph,
  RegionNode,
} from './types.js';

export interface GraphOptions {
  readonly seed?: number;
  readonly nodeCount?: number;
  /** Mix non-hot node engines deterministically (`V2-8a`). */
  readonly roleBlindMixing?: boolean;
  /** Thermal mixed partition with seeded multi-hot engines (`V2-8b-3a`). */
  readonly thermalPartition?: boolean;
  /** Engine pool size for thermal node assignment (`V2-8b-3b`). */
  readonly engineCount?: number;
}

function fixedSlotsOf(fn: FunctionIR): Set<number> {
  const fixed = new Set<number>();
  for (const block of fn.blocks) {
    for (const op of block.ops) {
      const window = contiguousWindowOf(op);
      if (window === null) continue;
      // The legacy permutation reserves the base slot even for an empty window.
      if (window.start < fn.localCount) fixed.add(window.start);
      for (let index = 1; index < window.count; index++) {
        const slot = window.start + index;
        if (slot < fn.localCount) fixed.add(slot);
      }
    }
  }
  return fixed;
}

function targetsOf(term: IrTerminator): readonly number[] {
  return terminatorTargets(term);
}

function partitionFunction(fn: FunctionIR, options: GraphOptions): MeshFunctionGraph {
  const seed = options.seed ?? 0;
  const plan = planMeshFunction(fn, {
    ...(options.thermalPartition === true
      ? { thermal: true, seed }
      : { archetypes: true }),
    ...(options.nodeCount === undefined ? {} : { nodeCount: options.nodeCount }),
    ...(options.engineCount === undefined ? {} : { engineCount: options.engineCount }),
  });
  const fixedSlots = fixedSlotsOf(fn);
  const engineCount = Math.max(1, Math.floor(options.engineCount ?? 4));
  const localByBlock = new Map<number, { node: number; local: number }>();
  const nodes: RegionNode[] = [];
  for (let nodeId = 0; nodeId < plan.nodeCount; nodeId++) {
    const blocks = fn.blocks.filter((block) => plan.assignments.get(block.id) === nodeId);
    const localBlocks: BasicBlock[] = blocks.map((block, local) => {
      localByBlock.set(block.id, { node: nodeId, local });
      return { ...block, id: local };
    });
    const isHot = blocks.some((block) => block.isHotLoop);
    const archetypeEngine = plan.nodeArchetypes?.[nodeId] ?? 0;
    const engineVariant =
      plan.nodeEngines?.[nodeId] ??
      (options.roleBlindMixing === true && !isHot && engineCount > 1
        ? 1 + (deriveSubSeed(seed, `role:${String(fn.id)}:${String(nodeId)}`) % (engineCount - 1))
        : archetypeEngine % engineCount);
    nodes.push({
      id: nodeId,
      archetype: archetypeName(archetypeEngine),
      archId: 'register',
      engineVariant,
      isHot,
      blocks: localBlocks,
      sourceBlockIds: blocks.map((block) => block.id),
      exceptions: fn.exceptions.filter((entry) =>
        blocks.some(
          (block) =>
            block.id >= entry.tryStartBlock && block.id <= entry.tryEndBlock,
        ),
      ),
      slotLayout: makePermutation(
        fn.localCount,
        fixedSlots,
        deriveSubSeed(seed, `layout:${String(fn.id)}:${String(nodeId)}`),
      ),
    });
  }

  const edges: MeshEdge[] = [];
  const seen = new Set<string>();
  for (const block of fn.blocks) {
    const from = localByBlock.get(block.id);
    if (from === undefined) continue;
    for (const target of targetsOf(block.terminator)) {
      const to = localByBlock.get(target);
      if (to === undefined || to.node === from.node) continue;
      const key = `${String(from.node)}:${String(from.local)}:${String(to.node)}:${String(to.local)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const hijackedOps: HijackedIrOp[] = [];
      edges.push({
        id: edges.length,
        fromNode: from.node,
        fromLocalBlock: from.local,
        toNode: to.node,
        toLocalBlock: to.local,
        hijackedOps,
        attachments: new Map<string, unknown>(),
      });
    }
  }

  return {
    fnId: fn.id,
    name: fn.name,
    strict: fn.strict,
    isAsync: fn.isAsync,
    isArrow: fn.isArrow,
    paramCount: fn.paramCount,
    totalParams: fn.totalParams,
    localCount: fn.localCount,
    capturedCells: fn.capturedCells,
    fixedSlots,
    nodes,
    edges,
  };
}

/**
 * `CALL_DIRECT` affinity (`V2-8b-3b`).
 *
 * A function entry node that is called from a hot node prefers the caller's
 * engine so the callee runs inside the same `_d<engine>` slice. Hot entry
 * nodes keep their dedicated engine to preserve multi-hot separation.
 */
function applyCallAffinity(
  module: ModuleIR,
  functions: readonly MeshFunctionGraph[],
  engineCount: number,
): readonly MeshFunctionGraph[] {
  if (engineCount <= 1) return functions;
  const indexById = new Map<number, number>();
  module.functions.forEach((fn, index) => indexById.set(fn.id, index));
  const pinned = new Set<string>();
  const updates = new Map<string, number>();
  for (let index = 0; index < functions.length; index++) {
    const graph = functions[index]!;
    for (const node of graph.nodes) {
      if (!node.isHot) continue;
      for (const block of node.blocks) {
        for (const op of block.ops) {
          if (op.op !== 'CALL_DIRECT') continue;
          const targetIndex = indexById.get(op.fnId);
          if (targetIndex === undefined || targetIndex === index) continue;
          const entry = functions[targetIndex]!.nodes[0];
          if (entry === undefined || entry.isHot) continue;
          const key = `${String(functions[targetIndex]!.fnId)}:${String(entry.id)}`;
          if (pinned.has(key)) continue;
          pinned.add(key);
          updates.set(key, node.engineVariant);
        }
      }
    }
  }
  if (updates.size === 0) return functions;
  return functions.map((graph) => ({
    ...graph,
    nodes: graph.nodes.map((node) => {
      const engine = updates.get(`${String(graph.fnId)}:${String(node.id)}`);
      return engine === undefined ? node : { ...node, engineVariant: engine };
    }),
  }));
}

/** Partitions every function and records the pre-assembly routing graph. */
export function partitionModule(module: ModuleIR, options: GraphOptions = {}): MeshModuleGraph {
  const issues = validateIrModule(module);
  if (issues.length > 0) {
    const first = issues[0]!;
    const where =
      first.opIndex === -1
        ? `block ${String(first.blockId)} terminator`
        : `block ${String(first.blockId)} op ${String(first.opIndex)}`;
    throw new Error(
      `IR validation failed: ${first.code} in function ${String(first.fnId)} ${where} (${first.message})`,
    );
  }
  const functions = module.functions.map((fn) => partitionFunction(fn, options));
  const engineCount = Math.max(1, Math.floor(options.engineCount ?? 4));
  return {
    constants: module.constants,
    functions:
      options.thermalPartition === true
        ? applyCallAffinity(module, functions, engineCount)
        : functions,
    entries: module.entries ?? [{ key: 'entry', fnId: 0 }],
    metadata: new Map<string, unknown>([
      ['sourceType', module.sourceType],
      ['strict', module.strict],
      ['fixedSlots', 'ir.spec.contiguousWindow'],
    ]),
  };
}
