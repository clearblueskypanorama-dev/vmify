import type { MeshFunctionGraph, MeshModuleGraph, RegionNode } from '../graph/types.js';
import type { DynamicSuperopSpec } from '../isa/dynamic-superops.js';
import { Op, instructionSize } from '../isa/spec.js';
import type { HijackedEdgeOp, VmFunction, VmProgram } from '../runtime/types.js';

/**
 * Cold-boundary candidates for the v2 artifact stage (`V2-5b`).
 *
 * The v1 path derives candidates from `FunctionIR` and rebuilds the bytecode.
 * v2 already has the compiled node table, so this scans the compiled block
 * range and confirms the trailing instruction really is a plain `Int32` arm
 * (a fused superop disqualified the site). Operand slots come from the logical
 * graph ops, not the permuted code, so the chaos planner can apply `π_B`.
 */

export interface EntangleCandidate {
  readonly blockId: number;
  readonly opIndices: readonly number[];
  /** Logical slots; the edge planner maps them through the target `π_B`. */
  readonly ops: readonly HijackedEdgeOp[];
}

const HIJACK_OPS: ReadonlySet<string> = new Set(['ADD_I32', 'SUB_I32', 'BIT_XOR']);

interface CompiledCandidate {
  readonly blockId: number;
  readonly opIndices: readonly number[];
  readonly ops: EntangleCandidate['ops'];
}

function inTryRange(node: RegionNode, blockId: number): boolean {
  for (const entry of node.exceptions) {
    if (blockId >= entry.tryStartBlock && blockId <= entry.tryEndBlock) return true;
  }
  return false;
}

function compiledNode(fn: VmFunction | undefined, nodeIndex: number) {
  return fn?.nodes?.[nodeIndex];
}

function blockRange(
  node: NonNullable<ReturnType<typeof compiledNode>>,
  localBlockId: number,
): { readonly start: number; readonly end: number } | null {
  const starts = [...node.blocks].sort((left, right) => left.offset - right.offset);
  const index = starts.findIndex((block) => block.id === localBlockId);
  if (index < 0) return null;
  const start = starts[index]!.offset;
  const end = starts[index + 1]?.offset ?? node.code.length;
  return start < end ? { start, end } : null;
}

function candidateForBlock(
  fn: MeshFunctionGraph,
  nodeIndex: number,
  localBlockId: number,
  blockId: number,
  vm: VmFunction | undefined,
  superops: readonly DynamicSuperopSpec[],
): CompiledCandidate | null {
  const node = fn.nodes[nodeIndex]!;
  const block = node.blocks[localBlockId]!;
  if (block.loopDepth !== 0 || block.isHotLoop) return null;
  if (inTryRange(node, blockId)) return null;

  const terminator = block.terminator;
  if (terminator.op !== 'JMP' && terminator.op !== 'MESH_JUMP') return null;
  const targetNode = fn.nodes.findIndex((entry) =>
    entry.sourceBlockIds.includes(terminator.targetBlock),
  );
  if (targetNode < 0 || targetNode === nodeIndex) return null;

  const vmNode = compiledNode(vm, nodeIndex);
  if (vmNode === undefined) return null;
  const range = blockRange(vmNode, localBlockId);
  if (range === null) return null;

  const starts: { readonly pc: number; readonly op: number }[] = [];
  let pc = range.start;
  while (pc < range.end) {
    const op = vmNode.code[pc]!;
    const size = instructionSize(op, superops);
    if (size <= 0 || pc + size > range.end) return null;
    starts.push({ pc, op });
    pc += size;
  }
  if (starts.length === 0) return null;
  const last = starts[starts.length - 1]!;
  if (last.op !== Op.JMP && last.op !== Op.MESH_JUMP) return null;

  const selected: { readonly index: number; readonly op: EntangleCandidate['ops'][number] }[] = [];
  for (let offset = 0; offset < 2; offset++) {
    const instruction = starts[starts.length - 2 - offset];
    if (instruction === undefined) break;
    const irIndex = block.ops.length - 1 - offset;
    const irOp = block.ops[irIndex];
    if (irOp === undefined || !HIJACK_OPS.has(irOp.op)) break;
    if (irOp.op !== 'ADD_I32' && irOp.op !== 'SUB_I32' && irOp.op !== 'BIT_XOR') break;
    if (instruction.op !== Op[irOp.op]) break;
    selected.push({
      index: irIndex,
      op: { op: irOp.op, dst: irOp.dst, a: irOp.a, b: irOp.b },
    });
  }
  if (selected.length === 0) return null;
  selected.reverse();
  return {
    blockId,
    opIndices: selected.map((entry) => entry.index),
    ops: selected.map((entry) => entry.op),
  };
}

/** Finds conservative cold-boundary hijack candidates in the compiled mesh. */
export function findCompiledEntangleCandidates(
  graph: MeshModuleGraph,
  program: VmProgram,
  superops: readonly DynamicSuperopSpec[],
): ReadonlyMap<number, ReadonlyMap<number, EntangleCandidate>> {
  const byFunction = new Map<number, ReadonlyMap<number, EntangleCandidate>>();
  graph.functions.forEach((fn, fnIndex) => {
    if (fn.nodes.length <= 1) return;
    const vm = program.functions[fnIndex];
    const candidates = new Map<number, EntangleCandidate>();
    fn.nodes.forEach((node, nodeIndex) => {
      node.blocks.forEach((_block, localBlockId) => {
        const blockId = node.sourceBlockIds[localBlockId];
        if (blockId === undefined) return;
        const candidate = candidateForBlock(
          fn,
          nodeIndex,
          localBlockId,
          blockId,
          vm,
          superops,
        );
        if (candidate !== null) candidates.set(blockId, candidate);
      });
    });
    if (candidates.size > 0) byFunction.set(fn.fnId, candidates);
  });
  return byFunction;
}
