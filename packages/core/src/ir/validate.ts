import {
  readSlotsOf,
  readTerminatorSlots,
  writeSlotsOf,
  writeTerminatorSlots,
} from './spec.js';
import type { FunctionIR, IrTerminator, ModuleIR } from './types.js';

/**
 * Function-level definite assignment (`V2-7.1`).
 *
 * `isa/validate.ts` checks one assembled node at a time, so a slot written in
 * node A and read in node B never sees a dominating write. This pass runs on
 * `FunctionIR` before partitioning and follows both explicit terminators and
 * exception edges, so the same guarantee holds across the whole frame.
 */

export interface IrValidationIssue {
  readonly fnId: number;
  readonly blockId: number;
  /** Index into `block.ops`; `-1` marks the block terminator. */
  readonly opIndex: number;
  readonly code: 'slot_read_before_write';
  readonly message: string;
}

function successorsOf(terminator: IrTerminator): readonly number[] {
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

function intersect(left: ReadonlySet<number>, right: ReadonlySet<number>): Set<number> {
  const result = new Set<number>();
  for (const value of left) {
    if (right.has(value)) result.add(value);
  }
  return result;
}

function sameSet(left: ReadonlySet<number>, right: ReadonlySet<number>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

export function validateIrFunction(fn: FunctionIR): IrValidationIssue[] {
  const issues: IrValidationIssue[] = [];
  const entry = fn.blocks[0];
  if (entry === undefined) return issues;
  const byId = new Map(fn.blocks.map((block) => [block.id, block]));

  const initial = new Set<number>();
  for (let slot = 0; slot < Math.min(fn.totalParams, fn.localCount); slot++) {
    initial.add(slot);
  }
  // The frame prologue installs captured cells before the first instruction.
  for (const slot of fn.capturedCells) {
    if (slot < fn.localCount) initial.add(slot);
  }

  const incoming = new Map<number, Set<number>>([[entry.id, initial]]);
  const outgoing = new Map<number, Set<number>>();
  const queued = new Set<number>([entry.id]);
  const worklist = [entry.id];
  const reported = new Set<string>();

  const report = (blockId: number, opIndex: number, slot: number): void => {
    const key = `${String(blockId)}:${String(opIndex)}:${String(slot)}`;
    if (reported.has(key)) return;
    reported.add(key);
    issues.push({
      fnId: fn.id,
      blockId,
      opIndex,
      code: 'slot_read_before_write',
      message: `slot ${String(slot)} is read before a dominating write`,
    });
  };
  const enqueue = (blockId: number, state: ReadonlySet<number>): void => {
    if (!byId.has(blockId)) return;
    const existing = incoming.get(blockId);
    const merged = existing === undefined ? new Set(state) : intersect(existing, state);
    if (existing !== undefined && sameSet(existing, merged)) return;
    incoming.set(blockId, merged);
    if (!queued.has(blockId)) {
      queued.add(blockId);
      worklist.push(blockId);
    }
  };

  while (worklist.length > 0) {
    const blockId = worklist.pop()!;
    queued.delete(blockId);
    const block = byId.get(blockId);
    const state = incoming.get(blockId);
    if (block === undefined || state === undefined) continue;

    const current = new Set(state);
    block.ops.forEach((op, index) => {
      for (const slot of readSlotsOf(op)) {
        if (slot >= fn.localCount) continue;
        if (!current.has(slot)) report(blockId, index, slot);
      }
      for (const slot of writeSlotsOf(op)) {
        if (slot < fn.localCount) current.add(slot);
      }
    });

    const terminator = block.terminator;
    for (const slot of readTerminatorSlots(terminator)) {
      if (slot >= fn.localCount) continue;
      if (!current.has(slot)) report(blockId, -1, slot);
    }
    for (const slot of writeTerminatorSlots(terminator)) {
      if (slot < fn.localCount) current.add(slot);
    }

    const previous = outgoing.get(blockId);
    if (previous !== undefined && sameSet(previous, current)) continue;
    outgoing.set(blockId, current);

    for (const successor of successorsOf(terminator)) enqueue(successor, current);

    // A throw anywhere in the try range enters the catch with the state that
    // holds at the try entry. The runtime writes the thrown value into the
    // catch slot before the handler body runs.
    for (const exception of fn.exceptions) {
      if (exception.catchBlock === null || exception.tryStartBlock !== blockId) continue;
      const seed = new Set(state);
      if (exception.catchSlot !== null && exception.catchSlot < fn.localCount) {
        seed.add(exception.catchSlot);
      }
      enqueue(exception.catchBlock, seed);
    }
  }

  return issues;
}

export function validateIrModule(module: ModuleIR): IrValidationIssue[] {
  const issues: IrValidationIssue[] = [];
  for (const fn of module.functions) {
    issues.push(...validateIrFunction(fn));
  }
  return issues;
}
