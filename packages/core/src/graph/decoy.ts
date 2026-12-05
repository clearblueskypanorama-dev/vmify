import {
  readSlotsOf,
  readTerminatorSlots,
  writeSlotsOf,
  writeTerminatorSlots,
} from '../ir/spec.js';
import type { BasicBlock, ExceptionEntry } from '../ir/types.js';
import { analyzeLiveness } from './liveness.js';
import type { MeshFunctionGraph, RegionNode } from './types.js';

/**
 * Tier 1 quiescent-slot planning (`V2-8e`).
 *
 * A slot is quiescent for a hot node when it is live on entry and exit of every
 * block in that node but never used inside it. Masking or swapping such a slot
 * for the duration of the node is therefore invisible to the loop body, while
 * still giving a tracer a different slot value.
 */

function nodeBlocks(fn: MeshFunctionGraph): BasicBlock[] {
  const blocks: BasicBlock[] = [];
  for (const node of fn.nodes) {
    node.blocks.forEach((block, local) => {
      const source = node.sourceBlockIds[local];
      if (source !== undefined) blocks.push({ ...block, id: source });
    });
  }
  return blocks;
}

function exceptionsOf(fn: MeshFunctionGraph): ExceptionEntry[] {
  const seen = new Set<string>();
  const entries: ExceptionEntry[] = [];
  for (const node of fn.nodes) {
    for (const entry of node.exceptions) {
      const key = [
        entry.tryStartBlock,
        entry.tryEndBlock,
        entry.catchBlock ?? -1,
        entry.finallyBlock ?? -1,
      ].join(':');
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(entry);
    }
  }
  return entries;
}

function usedSlots(block: BasicBlock): readonly number[] {
  const used = new Set<number>();
  for (const op of block.ops) {
    for (const slot of readSlotsOf(op)) used.add(slot);
    for (const slot of writeSlotsOf(op)) used.add(slot);
  }
  for (const slot of readTerminatorSlots(block.terminator)) used.add(slot);
  for (const slot of writeTerminatorSlots(block.terminator)) used.add(slot);
  return [...used];
}

function quiescentSlots(
  fn: MeshFunctionGraph,
  node: RegionNode,
  liveIn: ReadonlyMap<number, ReadonlySet<number>>,
  liveOut: ReadonlyMap<number, ReadonlySet<number>>,
): readonly number[] | undefined {
  let across: Set<number> | undefined;
  const used = new Set<number>();
  let valid = true;
  node.sourceBlockIds.forEach((source, local) => {
    if (!valid) return;
    const entry = liveIn.get(source);
    const exit = liveOut.get(source);
    if (entry === undefined || exit === undefined) {
      valid = false;
      return;
    }
    const crossing = new Set<number>();
    for (const slot of entry) if (exit.has(slot)) crossing.add(slot);
    across =
      across === undefined
        ? crossing
        : new Set([...across].filter((slot) => crossing.has(slot)));
    const block = node.blocks[local];
    if (block !== undefined) for (const slot of usedSlots(block)) used.add(slot);
  });
  if (!valid || across === undefined) return undefined;
  const excluded = new Set<number>([...fn.capturedCells, ...fn.fixedSlots]);
  const candidates = [...across]
    .filter((slot) => !used.has(slot) && !excluded.has(slot))
    .sort((left, right) => left - right);
  return candidates.length === 0 ? undefined : candidates;
}

/**
 * Returns logical quiescent slots per hot node id. Callers map them through the
 * node's slot permutation when it is active.
 */
export function planQuiescentSlots(
  fn: MeshFunctionGraph,
): ReadonlyMap<number, readonly number[]> {
  if (!fn.nodes.some((node) => node.isHot)) return new Map();
  const blocks = nodeBlocks(fn);
  if (blocks.length === 0) return new Map();
  const analysis = analyzeLiveness(blocks, {
    slotCount: fn.localCount,
    ...(fn.nodes.some((node) => node.exceptions.length > 0)
      ? { exceptions: exceptionsOf(fn) }
      : {}),
  });
  const liveIn = new Map<number, ReadonlySet<number>>();
  const liveOut = new Map<number, ReadonlySet<number>>();
  for (const [id, block] of analysis.blocks) {
    liveIn.set(id, block.liveIn);
    liveOut.set(id, block.liveOut);
  }
  const plan = new Map<number, readonly number[]>();
  for (const node of fn.nodes) {
    if (!node.isHot) continue;
    const slots = quiescentSlots(fn, node, liveIn, liveOut);
    if (slots !== undefined) plan.set(node.id, slots);
  }
  return plan;
}
