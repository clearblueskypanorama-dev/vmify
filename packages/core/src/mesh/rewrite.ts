import { computeLoopDepths } from '../ir/loops.js';
import type {
  BasicBlock,
  ExceptionEntry,
  FunctionIR,
  IrTerminator,
} from '../ir/types.js';
import type { MeshNodeView, MeshRewriteResult } from './types.js';

interface LocatedBlock {
  readonly node: number;
  readonly local: number;
}

function consecutiveRuns(ids: readonly number[]): number[][] {
  const runs: number[][] = [];
  let current: number[] = [];
  for (const id of ids) {
    const previous = current[current.length - 1];
    if (previous !== undefined && id !== previous + 1) {
      runs.push(current);
      current = [];
    }
    current.push(id);
  }
  if (current.length > 0) runs.push(current);
  return runs;
}

/**
 * Rewrites a partitioned function into per-node views.
 *
 * Every reference that leaves a node becomes explicit:
 * - `JMP` becomes `MESH_JUMP`.
 * - A conditional/`AWAIT`/`END_FINALLY` edge gets a local bridge block whose
 *   only instruction is `MESH_JUMP`, so the source engine keeps its own pc
 *   space and the branching opcode never needs a node operand.
 * - `ExceptionEntry` is split per node and carries `catchNodeId` when the
 *   handler lives on another node.
 */
export function rewriteMeshFunction(
  fn: FunctionIR,
  assignments: ReadonlyMap<number, number>,
  nodeCount: number,
): MeshRewriteResult {
  if (nodeCount < 1) throw new Error(`invalid mesh node count ${String(nodeCount)}`);

  const nodeOfBlock = (blockId: number): number => {
    const node = assignments.get(blockId);
    if (node === undefined) {
      throw new Error(`mesh: function ${String(fn.id)} block ${String(blockId)} has no node`);
    }
    return node;
  };

  const loopDepths = computeLoopDepths(fn.blocks);
  const originals: BasicBlock[][] = Array.from({ length: nodeCount }, () => []);
  for (const block of fn.blocks) originals[nodeOfBlock(block.id)]!.push(block);

  const located = new Map<number, LocatedBlock>();
  const localToGlobal: number[][] = [];
  const blocks: BasicBlock[][] = [];
  for (let node = 0; node < nodeCount; node++) {
    const list = originals[node]!;
    localToGlobal.push(list.map((block) => block.id));
    blocks.push(
      list.map((block, local) => {
        located.set(block.id, { node, local });
        const depth = loopDepths.get(block.id) ?? block.loopDepth;
        return {
          ...block,
          id: local,
          loopDepth: depth,
          isHotLoop: depth >= 1,
          terminator: block.terminator,
        };
      }),
    );
  }

  const globalToNode = (blockId: number): number => {
    const entry = located.get(blockId);
    if (entry === undefined) {
      throw new Error(`mesh: function ${String(fn.id)} block ${String(blockId)} is not in a node`);
    }
    return entry.node;
  };

  let bridgeCount = 0;
  const addBridge = (
    sourceNode: number,
    loopDepth: number,
    targetNode: number,
    targetBlock: number,
  ): number => {
    const local = blocks[sourceNode]!.length;
    blocks[sourceNode]!.push({
      id: local,
      loopDepth,
      isHotLoop: false,
      ops: [],
      terminator: { op: 'MESH_JUMP', targetNodeId: targetNode, targetBlock },
    });
    localToGlobal[sourceNode]!.push(-1);
    bridgeCount++;
    return local;
  };

  const retarget = (block: BasicBlock, sourceNode: number, targetGlobal: number): IrTerminator => {
    const targetNode = globalToNode(targetGlobal);
    const local = located.get(targetGlobal)!.local;
    if (targetNode === sourceNode) return { op: 'JMP', targetBlock: local };
    return { op: 'MESH_JUMP', targetNodeId: targetNode, targetBlock: local };
  };

  for (const original of fn.blocks) {
    const sourceNode = globalToNode(original.id);
    const copy = blocks[sourceNode]![located.get(original.id)!.local]!;
    const depth = loopDepths.get(original.id) ?? original.loopDepth;
    const term = original.terminator;
    switch (term.op) {
      case 'JMP':
        copy.terminator = retarget(original, sourceNode, term.targetBlock);
        break;
      case 'JMP_IF_FALSE': {
        const thenNode = globalToNode(term.thenBlock);
        const elseNode = globalToNode(term.elseBlock);
        const thenBlock =
          thenNode === sourceNode
            ? located.get(term.thenBlock)!.local
            : addBridge(sourceNode, depth, thenNode, located.get(term.thenBlock)!.local);
        const elseBlock =
          elseNode === sourceNode
            ? located.get(term.elseBlock)!.local
            : addBridge(sourceNode, depth, elseNode, located.get(term.elseBlock)!.local);
        copy.terminator = {
          op: 'JMP_IF_FALSE',
          condSlot: term.condSlot,
          thenBlock,
          elseBlock,
        };
        break;
      }
      case 'AWAIT': {
        const resumeNode = globalToNode(term.resumeBlock);
        const resumeBlock =
          resumeNode === sourceNode
            ? located.get(term.resumeBlock)!.local
            : addBridge(
                sourceNode,
                depth,
                resumeNode,
                located.get(term.resumeBlock)!.local,
              );
        copy.terminator = {
          op: 'AWAIT',
          dstSlot: term.dstSlot,
          promiseSlot: term.promiseSlot,
          resumeBlock,
        };
        break;
      }
      case 'END_FINALLY': {
        const nextNode = globalToNode(term.nextBlock);
        const nextBlock =
          nextNode === sourceNode
            ? located.get(term.nextBlock)!.local
            : addBridge(
                sourceNode,
                depth,
                nextNode,
                located.get(term.nextBlock)!.local,
              );
        copy.terminator = { op: 'END_FINALLY', nextBlock };
        break;
      }
      case 'MESH_JUMP':
        copy.terminator = retarget(original, sourceNode, term.targetBlock);
        break;
      case 'RET':
      case 'THROW':
        copy.terminator = term;
        break;
    }
  }

  const exceptions: ExceptionEntry[][] = Array.from({ length: nodeCount }, () => []);
  for (const entry of fn.exceptions) {
    const tryBlocks = fn.blocks.filter(
      (block) => block.id >= entry.tryStartBlock && block.id <= entry.tryEndBlock,
    );
    if (tryBlocks.length === 0) continue;

    const catchEntry = entry.catchBlock === null ? null : (located.get(entry.catchBlock) ?? null);
    const finallyEntry =
      entry.finallyBlock === null ? null : (located.get(entry.finallyBlock) ?? null);
    const grouped = new Map<number, number[]>();
    for (const block of tryBlocks) {
      const at = located.get(block.id)!;
      const list = grouped.get(at.node);
      if (list === undefined) grouped.set(at.node, [at.local]);
      else list.push(at.local);
    }

    for (const [node, locals] of grouped) {
      locals.sort((a, b) => a - b);
      for (const run of consecutiveRuns(locals)) {
        const split: ExceptionEntry = {
          tryStartBlock: run[0]!,
          tryEndBlock: run[run.length - 1]!,
          catchBlock: catchEntry === null ? null : catchEntry.local,
          catchSlot: entry.catchSlot,
          finallyBlock:
            finallyEntry !== null && finallyEntry.node === node ? finallyEntry.local : null,
        };
        if (finallyEntry !== null && finallyEntry.node !== node) {
          throw new Error(
            `mesh: function ${String(fn.id)} finally block ${String(entry.finallyBlock)} crosses nodes`,
          );
        }
        if (catchEntry !== null && catchEntry.node !== node) {
          split.catchNodeId = catchEntry.node;
        }
        exceptions[node]!.push(split);
      }
    }
  }

  const nodes: MeshNodeView[] = blocks.map((list, nodeIndex) => ({
    nodeIndex,
    fn: { ...fn, blocks: list, exceptions: exceptions[nodeIndex]! },
    localToGlobal: localToGlobal[nodeIndex]!,
  }));

  return { nodes, bridgeCount };
}
