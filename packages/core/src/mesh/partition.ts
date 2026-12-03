import { computeLoopDepths, terminatorTargets } from '../ir/loops.js';
import type { BasicBlock, FunctionIR } from '../ir/types.js';
import { ARCHETYPE_ID, type Archetype } from './archetypes.js';
import {
  buildRegions,
  dominantArchetype,
  weighRegion,
} from './regions.js';
import type { MeshFunctionPlan, MeshPartitionOptions } from './types.js';

export { terminatorTargets } from '../ir/loops.js';

/**
 * M2.0 scaffold classifier: natural-loop blocks stay together on node 0 so a
 * hot loop never pays a `MESH_JUMP`; everything else lands on node 1. The
 * M2.2 preset path uses `archetypes: true` instead.
 */
export function classifyHotCold(block: BasicBlock, hot: ReadonlySet<number>): number {
  return hot.has(block.id) ? 0 : 1;
}

/** Assigns blocks to nodes without rewriting references. */
export function planMeshFunction(
  fn: FunctionIR,
  options: MeshPartitionOptions = {},
): MeshFunctionPlan {
  if (options.archetypes === true) return planArchetypeFunction(fn, options);
  return planHotColdFunction(fn, options);
}

/**
 * M2.2 role-aware planner. Regions are grouped first (loops, try/finally,
 * await), then each region gets an archetype hint. Regions are never split, so
 * a hot loop or a `finally` span cannot cross a node boundary.
 */
function planArchetypeFunction(
  fn: FunctionIR,
  options: MeshPartitionOptions,
): MeshFunctionPlan {
  const limit = Math.max(1, Math.floor(options.nodeCount ?? 4));
  const { regions, regionOf } = buildRegions(fn);

  if (limit === 1 || fn.blocks.length < 2 || regions.length <= 1) {
    const assignments = new Map<number, number>();
    for (const block of fn.blocks) assignments.set(block.id, 0);
    const weights = weighRegion(
      fn,
      fn.blocks.map((block) => block.id),
    );
    return {
      fn,
      nodeCount: 1,
      assignments,
      nodeArchetypes: [ARCHETYPE_ID[dominantArchetype(weights)]],
      fallback: false,
    };
  }

  const regionNode = new Map<number, number>();
  if (regions.length <= limit) {
    [...regions]
      .sort((a, b) => a.firstBlock - b.firstBlock)
      .forEach((region, index) => regionNode.set(region.id, index));
  } else {
    const ordered = [...regions].sort((a, b) => a.firstBlock - b.firstBlock);
    const entryRegion = ordered.find((region) => regionOf.get(fn.blocks[0]!.id) === region.id)!;
    const candidates = ordered
      .filter((region) => region.id !== entryRegion.id)
      .sort((a, b) => b.blocks.length - a.blocks.length || a.firstBlock - b.firstBlock);
    const anchors = [entryRegion, ...candidates.slice(0, limit - 1)];
    const nodeOfArchetype = new Map<Archetype, number>();
    const sizes = anchors.map((region) => region.blocks.length);
    anchors.forEach((region, index) => {
      regionNode.set(region.id, index);
      if (!nodeOfArchetype.has(region.archetype)) nodeOfArchetype.set(region.archetype, index);
    });
    for (const region of ordered) {
      if (regionNode.has(region.id)) continue;
      let node = nodeOfArchetype.get(region.archetype);
      if (node === undefined) {
        node = 0;
        for (let index = 1; index < sizes.length; index++) {
          if (sizes[index]! < sizes[node]!) node = index;
        }
      }
      regionNode.set(region.id, node);
      sizes[node]! += region.blocks.length;
    }
  }

  const assignments = new Map<number, number>();
  for (const block of fn.blocks) {
    assignments.set(block.id, regionNode.get(regionOf.get(block.id)!)!);
  }

  // The runtime starts a frame at node 0, so the entry block's node must be 0.
  const entryNode = assignments.get(fn.blocks[0]!.id)!;
  const usedNodes = [...new Set(assignments.values())].sort((a, b) => a - b);
  const orderedNodes = [entryNode, ...usedNodes.filter((node) => node !== entryNode)];
  const remap = new Map(orderedNodes.map((node, index) => [node, index]));
  for (const block of fn.blocks) assignments.set(block.id, remap.get(assignments.get(block.id)!)!);

  const nodeCount = orderedNodes.length;
  const blocksByNode: number[][] = Array.from({ length: nodeCount }, () => []);
  for (const block of fn.blocks) blocksByNode[assignments.get(block.id)!]!.push(block.id);
  const nodeArchetypes = blocksByNode.map((ids) =>
    ARCHETYPE_ID[dominantArchetype(weighRegion(fn, ids))],
  );

  const fallbackReason = verifyArchetypeLayout(fn, assignments);
  if (fallbackReason !== undefined) {
    for (const block of fn.blocks) assignments.set(block.id, 0);
    return {
      fn,
      nodeCount: 1,
      assignments,
      nodeArchetypes: [nodeArchetypes[0] ?? ARCHETYPE_ID.compute],
      fallback: true,
      fallbackReason,
    };
  }

  return { fn, nodeCount, assignments, nodeArchetypes, fallback: false };
}

/** Re-checks the invariants the rewrite layer relies on after any merging. */
function verifyArchetypeLayout(
  fn: FunctionIR,
  assignments: ReadonlyMap<number, number>,
): string | undefined {
  const byId = new Map(fn.blocks.map((block) => [block.id, block]));
  const hot = new Set<number>();
  for (const [blockId, depth] of computeLoopDepths(fn.blocks)) {
    if (depth >= 1) hot.add(blockId);
  }
  for (const block of fn.blocks) {
    if (!hot.has(block.id)) continue;
    for (const target of terminatorTargets(block.terminator)) {
      const targetBlock = byId.get(target);
      if (targetBlock === undefined) {
        return `block ${String(block.id)} targets missing block ${String(target)}`;
      }
      if (hot.has(targetBlock.id) && assignments.get(block.id) !== assignments.get(target)) {
        return `hot edge ${String(block.id)} -> ${String(target)} crosses nodes`;
      }
    }
  }
  for (const entry of fn.exceptions) {
    if (entry.finallyBlock === null) continue;
    const finallyNode = assignments.get(entry.finallyBlock);
    for (const block of fn.blocks) {
      if (block.id < entry.tryStartBlock || block.id > entry.tryEndBlock) continue;
      if (assignments.get(block.id) !== finallyNode) {
        return `finally block ${String(entry.finallyBlock)} crosses nodes`;
      }
    }
  }
  return undefined;
}

/** M2.0 hot/cold planner, retained for callers that pin the 2-node layout. */
function planHotColdFunction(
  fn: FunctionIR,
  options: MeshPartitionOptions,
): MeshFunctionPlan {
  const nodeCount = Math.max(1, Math.floor(options.nodeCount ?? 2));
  const depths = computeLoopDepths(fn.blocks);
  const hot = new Set<number>();
  for (const [blockId, depth] of depths) {
    if (depth >= 1) hot.add(blockId);
  }
  const classify =
    options.classify ?? ((block: BasicBlock, context: { hot: ReadonlySet<number> }) =>
      classifyHotCold(block, context.hot));
  const byId = new Map(fn.blocks.map((block) => [block.id, block]));
  const assignments = new Map<number, number>();
  let fallbackReason: string | undefined;

  if (nodeCount === 1 || fn.blocks.length < 2) {
    for (const block of fn.blocks) assignments.set(block.id, 0);
    return { fn, nodeCount: 1, assignments, fallback: false };
  }

  for (const block of fn.blocks) {
    const raw = Math.floor(classify(block, { hot }));
    assignments.set(block.id, raw >= 0 && raw < nodeCount ? raw : Math.abs(raw) % nodeCount);
  }

  // A custom classifier may split a hot loop; that is a hard speed regression.
  outer: for (const block of fn.blocks) {
    if (!hot.has(block.id)) continue;
    for (const target of terminatorTargets(block.terminator)) {
      const targetBlock = byId.get(target);
      if (targetBlock === undefined) {
        fallbackReason = `block ${String(block.id)} targets missing block ${String(target)}`;
        break outer;
      }
      if (
        hot.has(targetBlock.id) &&
        assignments.get(block.id) !== assignments.get(target)
      ) {
        fallbackReason = `hot edge ${String(block.id)} -> ${String(target)} crosses nodes`;
        break outer;
      }
    }
  }

  if (fallbackReason !== undefined) {
    for (const block of fn.blocks) assignments.set(block.id, 0);
    return { fn, nodeCount: 1, assignments, fallback: true, fallbackReason };
  }

  // The runtime starts a frame at node 0, so the node holding the first block
  // must take that index; the rest keep their classifier order.
  const used = [...new Set(assignments.values())].sort((a, b) => a - b);
  const entryNode = assignments.get(fn.blocks[0]!.id)!;
  const ordered = [entryNode, ...used.filter((node) => node !== entryNode)];
  const remap = new Map(ordered.map((oldNode, index) => [oldNode, index]));
  for (const block of fn.blocks) {
    assignments.set(block.id, remap.get(assignments.get(block.id)!)!);
  }

  return { fn, nodeCount: used.length, assignments, fallback: false };
}
