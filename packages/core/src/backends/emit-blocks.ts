import type { FunctionIR, IrOp, IrTerminator, ModuleIR } from '../ir/types.js';
import type { DynamicSuperopSites } from '../isa/dynamic-superops.js';
import type { Assembler } from '../runtime/encode.js';
import {
  emitRegisterMeshTerminator,
  emitRegisterOp,
  emitRegisterTerminator,
} from '../arch/register/emit.js';
import { emitBlockWithSuperops } from './superops.js';

/**
 * Low-level block emission shared by the single-node and mesh backends.
 *
 * The opcode and terminator tables live in `arch/register/emit.ts` (`V2-3a`);
 * this file keeps only the legacy block loop so the old and new register paths
 * cannot drift on operand meanings.
 */

export { UnsupportedIrError } from '../arch/register/emit.js';

export interface BlockEmission {
  readonly module: ModuleIR;
  readonly fn: FunctionIR;
  readonly assembler: Assembler;
  readonly labels: ReadonlyMap<number, number>;
  readonly reads: ReadonlyMap<number, number> | undefined;
  readonly enabledSuperops: ReadonlySet<string>;
  /** Fused handler sites for this function (`M3.3a`). */
  readonly dynamicSites?: DynamicSuperopSites;
  readonly labelFor: (targetId: number, blockId: number) => number;
  readonly emitTerminator: (terminator: IrTerminator, blockId: number) => void;
  /** Prefix for "missing label" errors; the mesh path names its nodes. */
  readonly errorPrefix?: string;
}

/**
 * Places labels and emits every block of `fn`, with superoperator fusion when
 * `reads` is present. Single-node and per-node emission differ only in how
 * cross-block targets and terminators resolve, so both share this loop.
 */
export function emitBlocks(emission: BlockEmission): void {
  const { module, fn, assembler, labels, reads, enabledSuperops, labelFor, emitTerminator } =
    emission;
  const prefix = emission.errorPrefix ?? '';
  for (let index = 0; index < fn.blocks.length; index++) {
    const block = fn.blocks[index]!;
    const label = labels.get(block.id);
    if (label === undefined) {
      throw new Error(`${prefix}missing label for block ${String(block.id)}`);
    }
    assembler.place(label);
    const nextBlockId = index + 1 < fn.blocks.length ? fn.blocks[index + 1]!.id : null;
    const emitOne = (op: IrOp): void =>
      emitRegisterOp(assembler, module, fn.id, block.id, fn.strict, op);
    if (reads !== undefined) {
      emitBlockWithSuperops(
        assembler,
        module,
        block,
        nextBlockId,
        reads,
        enabledSuperops,
        {
          emitOp: emitOne,
          emitTerminator: (terminator) => emitTerminator(terminator, block.id),
          labelFor: (targetId) => labelFor(targetId, block.id),
        },
        emission.dynamicSites?.get(block.id),
      );
    } else {
      for (const op of block.ops) emitOne(op);
      emitTerminator(block.terminator, block.id);
    }
  }
}

export function emitMeshTerminator(
  assembler: Assembler,
  fn: FunctionIR,
  blockId: number,
  terminator: IrTerminator,
  _labels: Map<number, number>,
  labelsByNode: readonly Map<number, number>[],
  nodeIndex: number,
): void {
  emitRegisterMeshTerminator(assembler, fn.id, blockId, terminator, labelsByNode, nodeIndex);
}

export function labelFor(
  labels: Map<number, number>,
  blockId: number,
  fn: FunctionIR,
  from: number,
): number {
  const label = labels.get(blockId);
  if (label === undefined) {
    throw new Error(
      `function ${String(fn.id)} block ${String(from)} branches to unknown block ${String(blockId)}`,
    );
  }
  return label;
}

export function emitTerminator(
  assembler: Assembler,
  fn: FunctionIR,
  blockId: number,
  terminator: IrTerminator,
  labels: Map<number, number>,
): void {
  emitRegisterTerminator(assembler, fn.id, blockId, terminator, (target) =>
    labelFor(labels, target, fn, blockId),
  );
}
