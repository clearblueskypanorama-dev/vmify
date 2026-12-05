import { computeLoopDepths, terminatorTargets } from '../ir/loops.js';
import type { BasicBlock, FunctionIR } from '../ir/types.js';
import { createSeededPrng } from '../mutation/prng.js';
import { deriveSubSeed } from '../mutation/seed.js';
import { ARCHETYPE_ID, type Archetype } from './archetypes.js';
import {
  buildRegions,
  dominantArchetype,
  weighRegion,
  type MeshRegion,
} from './regions.js';
import type { MeshFunctionPlan, MeshPartitionOptions } from './types.js';

export { terminatorTargets } from '../ir/loops.js';

/** Hot-node camouflage spillover caps (`V2-8b-3a`). */
export const MAX_HOT_SPILLOVER_BLOCKS = 2;
export const MAX_HOT_EXTRA_OPCODES = 4;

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
  if (options.thermal === true) return planThermalFunction(fn, options);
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

/**
 * Thermal mixed planner (`V2-8b-3a`).
 *
 * Hot regions connected by hot edges form one component; each component gets a
 * dedicated node so no hot edge crosses a node boundary. Overflow components
 * merge into the smallest hot node, then cold regions fill the remaining nodes
 * with seeded size balancing. A capped camouflage pass lets small cold leaf
 * regions join a hot node so its opcode histogram is not a clean fingerprint.
 */
function planThermalFunction(
  fn: FunctionIR,
  options: MeshPartitionOptions,
): MeshFunctionPlan {
  const seed = options.seed ?? 0;
  const limit = Math.max(1, Math.floor(options.nodeCount ?? 4));
  const engineCount = Math.max(1, Math.floor(options.engineCount ?? 4));
  const engineOrder = Array.from({ length: engineCount }, (_, engine) => engine);
  shuffleInPlace(
    engineOrder,
    createSeededPrng(deriveSubSeed(seed, `thermal:engines:${String(fn.id)}`)),
  );
  const singleNode = (reason?: string): MeshFunctionPlan => ({
    fn,
    nodeCount: 1,
    assignments: new Map(fn.blocks.map((block) => [block.id, 0])),
    nodeArchetypes: [
      ARCHETYPE_ID[
        dominantArchetype(weighRegion(fn, fn.blocks.map((block) => block.id)))
      ],
    ],
    nodeEngines: [engineOrder[0]!],
    fallback: reason !== undefined,
    ...(reason === undefined ? {} : { fallbackReason: reason }),
  });

  if (limit === 1 || fn.blocks.length < 2) return singleNode();
  const { regions, regionOf } = buildRegions(fn);
  if (regions.length <= 1) return singleNode();

  const byId = new Map(fn.blocks.map((block) => [block.id, block]));
  const hot = new Set<number>();
  for (const [blockId, depth] of computeLoopDepths(fn.blocks)) {
    if (depth >= 1) hot.add(blockId);
  }
  const isHotRegion = (region: MeshRegion): boolean =>
    region.blocks.some((id) => hot.has(id));

  const successors = new Map<number, Set<number>>();
  const predecessors = new Map<number, Set<number>>();
  for (const block of fn.blocks) {
    const from = regionOf.get(block.id)!;
    for (const target of terminatorTargets(block.terminator)) {
      const to = regionOf.get(target);
      if (to === undefined || to === from) continue;
      addTo(successors, from, to);
      addTo(predecessors, to, from);
    }
  }

  const ordered = [...regions].sort((left, right) => left.firstBlock - right.firstBlock);
  const entryRegion = ordered.find(
    (region) => regionOf.get(fn.blocks[0]!.id) === region.id,
  )!;

  // Union hot regions joined by a hot edge so the invariant holds by design.
  const parent = new Map<number, number>();
  for (const region of ordered) if (isHotRegion(region)) parent.set(region.id, region.id);
  const find = (value: number): number => {
    let root = value;
    while (parent.get(root) !== root) root = parent.get(root)!;
    while (parent.get(value) !== root) {
      const next = parent.get(value)!;
      parent.set(value, root);
      value = next;
    }
    return root;
  };
  for (const block of fn.blocks) {
    if (!hot.has(block.id)) continue;
    const from = regionOf.get(block.id)!;
    for (const target of terminatorTargets(block.terminator)) {
      if (!hot.has(target)) continue;
      const to = regionOf.get(target)!;
      if (from === to) continue;
      const left = find(from);
      const right = find(to);
      if (left !== right) parent.set(right, left);
    }
  }
  const groups = new Map<number, number[]>();
  for (const region of ordered) {
    if (!isHotRegion(region)) continue;
    const root = find(region.id);
    const list = groups.get(root);
    if (list === undefined) groups.set(root, [region.id]);
    else list.push(region.id);
  }

  const regionNode = new Map<number, number>();
  const nodeRegions = new Map<number, number[]>();
  const nodeSizes = new Map<number, number>();
  const assignRegion = (regionId: number, node: number): void => {
    regionNode.set(regionId, node);
    const list = nodeRegions.get(node);
    if (list === undefined) nodeRegions.set(node, [regionId]);
    else list.push(regionId);
    nodeSizes.set(
      node,
      (nodeSizes.get(node) ?? 0) + regions[regionId]!.blocks.length,
    );
  };

  const entryGroup = isHotRegion(entryRegion) ? find(entryRegion.id) : undefined;
  const hotNodes: number[] = [];
  if (entryGroup === undefined) {
    assignRegion(entryRegion.id, 0);
  } else {
    for (const regionId of groups.get(entryGroup) ?? []) assignRegion(regionId, 0);
    hotNodes.push(0);
  }
  let nextNode = 1;
  for (const [root, regionIds] of groups) {
    if (root === entryGroup) continue;
    if (nextNode >= limit) continue;
    for (const regionId of regionIds) assignRegion(regionId, nextNode);
    hotNodes.push(nextNode);
    nextNode += 1;
  }
  for (const [root, regionIds] of groups) {
    if (root === entryGroup || regionNode.has(regionIds[0]!)) continue;
    const target = smallestNode(hotNodes, nodeSizes);
    for (const regionId of regionIds) assignRegion(regionId, target);
  }

  // Camouflage spillover: only direct neighbours, never try/await regions.
  const spillExtra = new Map<number, number>();
  for (const node of hotNodes) {
    const opcodes = new Set<string>();
    for (const regionId of nodeRegions.get(node) ?? []) {
      for (const name of regionOpcodes(byId, regions[regionId]!)) opcodes.add(name);
    }
    let blocks = 0;
    const candidates = ordered.filter(
      (region) =>
        !regionNode.has(region.id) &&
        region.blocks.length <= MAX_HOT_SPILLOVER_BLOCKS &&
        !isExcludedRegion(fn, region, byId) &&
        (successors.get(region.id)?.size ?? 0) === 0 &&
        adjacentToNode(region, node, nodeRegions, successors, predecessors),
    );
    for (const region of candidates) {
      if (blocks + region.blocks.length > MAX_HOT_SPILLOVER_BLOCKS) continue;
      const names = regionOpcodes(byId, region);
      const extra = [...names].filter((name) => !opcodes.has(name));
      if ((spillExtra.get(node) ?? 0) + extra.length > MAX_HOT_EXTRA_OPCODES) continue;
      assignRegion(region.id, node);
      blocks += region.blocks.length;
      spillExtra.set(node, (spillExtra.get(node) ?? 0) + extra.length);
      for (const name of names) opcodes.add(name);
    }
  }

  const coldTargets: number[] = [];
  for (let node = 0; node < limit; node++) {
    if (!hotNodes.includes(node)) coldTargets.push(node);
  }
  const cold = ordered.filter((region) => !regionNode.has(region.id));
  shuffleInPlace(
    cold,
    createSeededPrng(deriveSubSeed(seed, `thermal:cold:${String(fn.id)}`)),
  );
  const targets = coldTargets.length > 0 ? coldTargets : hotNodes;
  for (const region of cold) {
    const target = smallestNode(targets, nodeSizes);
    assignRegion(region.id, target);
  }

  const assignments = new Map<number, number>();
  for (const block of fn.blocks) {
    assignments.set(block.id, regionNode.get(regionOf.get(block.id)!)!);
  }
  const entryNode = assignments.get(fn.blocks[0]!.id)!;
  const used = [...new Set(assignments.values())].sort((left, right) => left - right);
  const orderedNodes = [entryNode, ...used.filter((node) => node !== entryNode)];
  const remap = new Map(orderedNodes.map((node, index) => [node, index]));
  for (const block of fn.blocks) {
    assignments.set(block.id, remap.get(assignments.get(block.id)!)!);
  }
  const nodeCount = orderedNodes.length;

  const hotDense = hotNodes
    .map((node) => remap.get(node)!)
    .sort((left, right) => left - right);
  const nodeEngines = new Array<number>(nodeCount);
  hotDense.forEach((node, index) => {
    nodeEngines[node] = engineOrder[index % engineOrder.length]!;
  });
  let cursor = hotDense.length;
  for (let node = 0; node < nodeCount; node++) {
    if (nodeEngines[node] !== undefined) continue;
    nodeEngines[node] = engineOrder[cursor % engineOrder.length]!;
    cursor += 1;
  }

  const blocksByNode: number[][] = Array.from({ length: nodeCount }, () => []);
  for (const block of fn.blocks) blocksByNode[assignments.get(block.id)!]!.push(block.id);
  const nodeArchetypes = blocksByNode.map(
    (ids) => ARCHETYPE_ID[dominantArchetype(weighRegion(fn, ids))],
  );

  const fallbackReason = verifyArchetypeLayout(fn, assignments);
  if (fallbackReason !== undefined) return singleNode(fallbackReason);

  return { fn, nodeCount, assignments, nodeArchetypes, nodeEngines, fallback: false };
}

function shuffleInPlace<T>(
  values: T[],
  prng: { nextInt(maxExclusive: number): number },
): void {
  for (let index = values.length - 1; index > 0; index--) {
    const swap = prng.nextInt(index + 1);
    const value = values[index]!;
    values[index] = values[swap]!;
    values[swap] = value;
  }
}

function addTo(map: Map<number, Set<number>>, from: number, to: number): void {
  const set = map.get(from);
  if (set === undefined) map.set(from, new Set([to]));
  else set.add(to);
}

function smallestNode(
  nodes: readonly number[],
  sizes: ReadonlyMap<number, number>,
): number {
  let best = nodes[0]!;
  for (const node of nodes) {
    if ((sizes.get(node) ?? 0) < (sizes.get(best) ?? 0)) best = node;
  }
  return best;
}

function regionOpcodes(
  byId: ReadonlyMap<number, BasicBlock>,
  region: MeshRegion,
): Set<string> {
  const names = new Set<string>();
  for (const id of region.blocks) {
    const block = byId.get(id);
    if (block === undefined) continue;
    for (const op of block.ops) names.add(op.op);
    names.add(block.terminator.op);
  }
  return names;
}

function isExcludedRegion(
  fn: FunctionIR,
  region: MeshRegion,
  byId: ReadonlyMap<number, BasicBlock>,
): boolean {
  for (const id of region.blocks) {
    if (byId.get(id)?.terminator.op === 'AWAIT') return true;
    for (const entry of fn.exceptions) {
      if (id >= entry.tryStartBlock && id <= entry.tryEndBlock) return true;
    }
  }
  return false;
}

function adjacentToNode(
  region: MeshRegion,
  node: number,
  nodeRegions: ReadonlyMap<number, readonly number[]>,
  successors: ReadonlyMap<number, ReadonlySet<number>>,
  predecessors: ReadonlyMap<number, ReadonlySet<number>>,
): boolean {
  for (const from of nodeRegions.get(node) ?? []) {
    if (successors.get(from)?.has(region.id) === true) return true;
    if (predecessors.get(from)?.has(region.id) === true) return true;
  }
  return false;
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
