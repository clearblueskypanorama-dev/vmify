import type { BasicBlock, IrTerminator } from './types.js';

/** Successor block ids reachable by an explicit terminator. */
export function terminatorTargets(terminator: IrTerminator): number[] {
  switch (terminator.op) {
    case 'JMP':
      return [terminator.targetBlock];
    case 'JMP_IF_FALSE':
      return [terminator.thenBlock, terminator.elseBlock];
    case 'AWAIT':
      return [terminator.resumeBlock];
    case 'END_FINALLY':
      return [terminator.nextBlock];
    case 'MESH_JUMP':
      return [terminator.targetBlock];
    case 'RET':
    case 'THROW':
      return [];
  }
}

/**
 * Natural-loop depth per block.
 *
 * Lowering creates the loop test/body/update blocks before pushing the loop
 * target, so a creation-time counter cannot label them. This pass finds DFS
 * back edges and unions their natural loops instead; a block inside nested
 * loops gets depth 2. Consumers use `depth >= 1` as the hot predicate.
 */
export function computeLoopDepths(blocks: readonly BasicBlock[]): Map<number, number> {
  const byId = new Map(blocks.map((block) => [block.id, block]));
  const successors = new Map<number, number[]>();
  const predecessors = new Map<number, number[]>();
  for (const block of blocks) {
    successors.set(block.id, []);
    predecessors.set(block.id, []);
  }
  for (const block of blocks) {
    for (const target of terminatorTargets(block.terminator)) {
      if (!byId.has(target)) continue;
      successors.get(block.id)!.push(target);
      predecessors.get(target)!.push(block.id);
    }
  }

  const state = new Map<number, number>();
  const backEdges: { header: number; latch: number }[] = [];
  const visit = (id: number): void => {
    state.set(id, 1);
    for (const next of successors.get(id)!) {
      const seen = state.get(next) ?? 0;
      if (seen === 1) backEdges.push({ header: next, latch: id });
      else if (seen === 0) visit(next);
    }
    state.set(id, 2);
  };
  for (const block of blocks) {
    if ((state.get(block.id) ?? 0) === 0) visit(block.id);
  }

  const depths = new Map<number, number>();
  for (const { header, latch } of backEdges) {
    const loop = new Set<number>([header]);
    const stack = [latch];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (loop.has(id)) continue;
      loop.add(id);
      for (const previous of predecessors.get(id)!) {
        if (previous !== header) stack.push(previous);
      }
    }
    for (const id of loop) depths.set(id, (depths.get(id) ?? 0) + 1);
  }
  return depths;
}
