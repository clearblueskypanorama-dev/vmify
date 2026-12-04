import type { ExceptionEntry, FunctionIR, IrOp } from '../ir/types.js';
import type { HijackedEdgeOp } from '../runtime/types.js';

/**
 * IRPass sidecar for Kerckhoffs Judo (`M3.2c`, `D29`).
 *
 * Candidates are conservative: a cold block that leaves its node through an
 * unconditional jump and ends in one or two pure `Int32` ops. The IR is never
 * mutated here; `removeOps` is applied only when the second pass commits.
 */
export interface EntangleCandidate {
  readonly blockId: number;
  readonly opIndices: readonly number[];
  /** Logical slots; the edge planner maps them through the target `π_B`. */
  readonly ops: readonly HijackedEdgeOp[];
}

const HIJACK_OPS: ReadonlySet<string> = new Set(['ADD_I32', 'SUB_I32', 'BIT_XOR']);

function inTryRange(exceptions: readonly ExceptionEntry[], blockId: number): boolean {
  for (const entry of exceptions) {
    if (blockId >= entry.tryStartBlock && blockId <= entry.tryEndBlock) return true;
  }
  return false;
}

function trailingHijackOps(
  blockId: number,
  ops: readonly IrOp[],
  excluded: ReadonlySet<string> | undefined,
): { readonly index: number; readonly op: HijackedEdgeOp }[] {
  const selected: { readonly index: number; readonly op: HijackedEdgeOp }[] = [];
  for (let index = ops.length - 1; index >= 0 && selected.length < 2; index--) {
    if (excluded?.has(`${String(blockId)}:${String(index)}`) === true) break;
    const op = ops[index]!;
    if (!HIJACK_OPS.has(op.op)) break;
    if (op.op !== 'ADD_I32' && op.op !== 'SUB_I32' && op.op !== 'BIT_XOR') break;
    selected.push({
      index,
      op: { op: op.op, dst: op.dst, a: op.a, b: op.b },
    });
  }
  return selected.reverse();
}

export function findEntangleCandidates(
  fn: FunctionIR,
  assignments: ReadonlyMap<number, number>,
  excluded?: ReadonlySet<string>,
): ReadonlyMap<number, EntangleCandidate> {
  const candidates = new Map<number, EntangleCandidate>();
  for (const block of fn.blocks) {
    const node = assignments.get(block.id);
    if (node === undefined) continue;
    if (block.loopDepth !== 0 || block.isHotLoop) continue;
    if (inTryRange(fn.exceptions, block.id)) continue;

    const terminator = block.terminator;
    if (terminator.op !== 'JMP' && terminator.op !== 'MESH_JUMP') continue;
    const targetNode = assignments.get(terminator.targetBlock);
    if (targetNode === undefined || targetNode === node) continue;

    const trailing = trailingHijackOps(block.id, block.ops, excluded);
    if (trailing.length === 0) continue;
    candidates.set(block.id, {
      blockId: block.id,
      opIndices: trailing.map((entry) => entry.index),
      ops: trailing.map((entry) => entry.op),
    });
  }
  return candidates;
}
