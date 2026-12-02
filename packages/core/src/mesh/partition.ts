import { computeLoopDepths, terminatorTargets } from '../ir/loops.js';
import type { BasicBlock, FunctionIR } from '../ir/types.js';
import type { MeshFunctionPlan, MeshPartitionOptions } from './types.js';

export { terminatorTargets } from '../ir/loops.js';

/**
 * M2.0 scaffold classifier: natural-loop blocks stay together on node 0 so a
 * hot loop never pays a `MESH_JUMP`; everything else lands on node 1. M2.2
 * replaces this with the role archetype classifier without touching the
 * rewrite/compile path.
 */
export function classifyHotCold(block: BasicBlock, hot: ReadonlySet<number>): number {
  return hot.has(block.id) ? 0 : 1;
}

/**
 * Assigns every block to a node without rewriting references.
 *
 * Invariants enforced here:
 * 1. Every block has exactly one assignment.
 * 2. No edge between two hot blocks crosses nodes, so a hot loop never
 *    executes a `MESH_JUMP`.
 * 3. Node indices are dense from 0.
 *
 * Edge closure for `try`/`await` is handled in `rewriteMeshFunction`: every
 * cross-node reference becomes an explicit `MESH_JUMP` or a bridge block, so
 * the partitioner does not need to move blocks and cannot lose handler state.
 */
export function planMeshFunction(
  fn: FunctionIR,
  options: MeshPartitionOptions = {},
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
