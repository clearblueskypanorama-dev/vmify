import {
  IR_OPS,
  readSlotsOf,
  readTerminatorSlots,
  writeSlotsOf,
  writeTerminatorSlots,
} from '../ir/spec.js';
import type {
  BasicBlock,
  ConstantValue,
  ExceptionEntry,
  IrOp,
  IrTerminator,
} from '../ir/types.js';

/**
 * Slot liveness and static value facts (`V2-8d`).
 *
 * The domain encoder only touches slots whose every definition is a statically
 * known Int32 and whose uses stay inside the supported op set. This pass builds
 * block `liveIn`/`liveOut`, def-use lists and a forward must analysis for Int32
 * closure and compile-time constants.
 */

export interface DataflowSite {
  readonly blockId: number;
  /** Index in `block.ops`; `-1` is the block terminator. */
  readonly opIndex: number;
}

export interface SlotFact {
  readonly int32: boolean;
  /** Present only when every reaching definition agrees on this Int32 value. */
  readonly constant?: number;
}

export interface BlockLiveness {
  readonly liveIn: ReadonlySet<number>;
  readonly liveOut: ReadonlySet<number>;
}

export interface LivenessAnalysis {
  readonly blocks: ReadonlyMap<number, BlockLiveness>;
  /** Slot to every defining site. */
  readonly defs: ReadonlyMap<number, readonly DataflowSite[]>;
  /** Slot to every reading site. */
  readonly uses: ReadonlyMap<number, readonly DataflowSite[]>;
  /** Abstract slot facts at block entry (after the fixpoint). */
  readonly entries: ReadonlyMap<number, ReadonlyMap<number, SlotFact>>;
  /** Facts before each op (`opIndex`) and before the terminator (`-1`). */
  readonly before: ReadonlyMap<
    number,
    ReadonlyMap<number, ReadonlyMap<number, SlotFact>>
  >;
  /** Slots whose definitions all produce a statically known Int32. */
  readonly int32Slots: ReadonlySet<number>;
  /** Slots whose definitions all produce the same Int32 constant. */
  readonly constants: ReadonlyMap<number, number>;
}

export interface LivenessOptions {
  /** Constants from the owning `ModuleIR`; `CONST` reads resolve through it. */
  readonly moduleConstants?: readonly ConstantValue[];
  /** Explicit function entry; additional roots are blocks without predecessors. */
  readonly entryBlockId?: number;
  /** Slot universe for the must analysis; defaults to the highest slot seen + 1. */
  readonly slotCount?: number;
  /**
   * Maps a terminator target to a block id in this set. Mesh targets outside
   * the set (or other nodes) return `undefined` and add no edge.
   */
  readonly resolveTarget?: (targetBlock: number) => number | undefined;
  /** Exception ranges whose catch/finally blocks receive conservative edges. */
  readonly exceptions?: readonly ExceptionEntry[];
}

function addSite(
  map: Map<number, DataflowSite[]>,
  slot: number,
  site: DataflowSite,
): void {
  const list = map.get(slot);
  if (list === undefined) map.set(slot, [site]);
  else list.push(site);
}

function terminatorTargets(term: IrTerminator): number[] {
  switch (term.op) {
    case 'JMP':
      return [term.targetBlock];
    case 'JMP_IF_FALSE':
      return [term.thenBlock, term.elseBlock];
    case 'MESH_JUMP':
      return [term.targetBlock];
    case 'AWAIT':
      return [term.resumeBlock];
    case 'END_FINALLY':
      return [term.nextBlock];
    case 'RET':
    case 'THROW':
      return [];
  }
}

/** Slots read before any write in the block. */
function useBeforeDef(block: BasicBlock): Set<number> {
  const defined = new Set<number>();
  const used = new Set<number>();
  for (const op of block.ops) {
    for (const slot of readSlotsOf(op)) if (!defined.has(slot)) used.add(slot);
    for (const slot of writeSlotsOf(op)) defined.add(slot);
  }
  for (const slot of readTerminatorSlots(block.terminator)) {
    if (!defined.has(slot)) used.add(slot);
  }
  return used;
}

function definedSlots(block: BasicBlock): Set<number> {
  const defined = new Set<number>();
  for (const op of block.ops) {
    for (const slot of writeSlotsOf(op)) defined.add(slot);
  }
  for (const slot of writeTerminatorSlots(block.terminator)) defined.add(slot);
  return defined;
}

function constantInt32(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined;
  if (Object.is(value, -0)) return undefined;
  if (value < -0x80000000 || value > 0x7fffffff) return undefined;
  return value | 0;
}

function foldConstant(
  op: IrOp,
  valueOf: (slot: number) => number | undefined,
): number | undefined {
  switch (op.op) {
    case 'MOV':
      return valueOf(op.src);
    case 'ADD_I32':
      return foldBinary(valueOf(op.a), valueOf(op.b), (a, b) => (a + b) | 0);
    case 'SUB_I32':
      return foldBinary(valueOf(op.a), valueOf(op.b), (a, b) => (a - b) | 0);
    case 'MUL_I32':
      return foldBinary(valueOf(op.a), valueOf(op.b), (a, b) => Math.imul(a, b));
    case 'IMUL32':
      return foldBinary(valueOf(op.a), valueOf(op.b), (a, b) => Math.imul(a, b));
    case 'BIT_AND':
      return foldBinary(valueOf(op.a), valueOf(op.b), (a, b) => a & b);
    case 'BIT_OR':
      return foldBinary(valueOf(op.a), valueOf(op.b), (a, b) => a | b);
    case 'BIT_XOR':
      return foldBinary(valueOf(op.a), valueOf(op.b), (a, b) => a ^ b);
    case 'SHL':
      return foldBinary(valueOf(op.a), valueOf(op.b), (a, b) => a << b);
    case 'SHR':
      return foldBinary(valueOf(op.a), valueOf(op.b), (a, b) => a >> b);
    case 'USHR':
      return foldBinary(valueOf(op.a), valueOf(op.b), (a, b) => a >>> b);
    case 'BIT_NOT': {
      const a = valueOf(op.src);
      return a === undefined ? undefined : ~a;
    }
    default:
      return undefined;
  }
}

function foldBinary(
  a: number | undefined,
  b: number | undefined,
  fold: (a: number, b: number) => number,
): number | undefined {
  return a === undefined || b === undefined ? undefined : fold(a, b);
}

function resultFact(
  op: IrOp,
  state: ReadonlyMap<number, SlotFact>,
  moduleConstants: readonly ConstantValue[],
): SlotFact | undefined {
  if (op.op === 'CONST') {
    const entry = moduleConstants[op.constIdx];
    const value = constantInt32(entry?.kind === 'number' ? entry.value : undefined);
    return value === undefined ? undefined : { int32: true, constant: value };
  }
  if (op.op === 'MOV') return state.get(op.src);
  if (!IR_OPS[op.op].int32Closed) return undefined;
  const allInt32 = readSlotsOf(op).every((slot) => state.get(slot)?.int32 === true);
  if (!allInt32) return undefined;
  const constant = foldConstant(op, (slot) => state.get(slot)?.constant);
  return constant === undefined ? { int32: true } : { int32: true, constant };
}

function applyOp(
  op: IrOp,
  state: Map<number, SlotFact>,
  moduleConstants: readonly ConstantValue[],
): void {
  const fact = resultFact(op, state, moduleConstants);
  for (const slot of writeSlotsOf(op)) {
    if (fact === undefined) state.delete(slot);
    else state.set(slot, fact);
  }
}

function meetInto(target: Map<number, SlotFact>, source: ReadonlyMap<number, SlotFact>): boolean {
  let changed = false;
  for (const [slot, fact] of [...target]) {
    const other = source.get(slot);
    if (other === undefined || !fact.int32 || !other.int32) {
      target.delete(slot);
      changed = true;
      continue;
    }
    if (fact.constant === undefined) {
      if (other.constant !== undefined) {
        target.set(slot, other);
        changed = true;
      }
      continue;
    }
    if (other.constant !== fact.constant) {
      target.set(slot, { int32: true });
      changed = true;
    }
  }
  return changed;
}

function sameSet(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}

export function analyzeLiveness(
  blocks: readonly BasicBlock[],
  options: LivenessOptions = {},
): LivenessAnalysis {
  const moduleConstants = options.moduleConstants ?? [];
  const byId = new Map<number, BasicBlock>();
  for (const block of blocks) byId.set(block.id, block);
  if (byId.size === 0) {
    return {
      blocks: new Map(),
      defs: new Map(),
      uses: new Map(),
      entries: new Map(),
      before: new Map(),
      int32Slots: new Set(),
      constants: new Map(),
    };
  }
  const resolve =
    options.resolveTarget ?? ((target: number) => (byId.has(target) ? target : undefined));

  const successors = new Map<number, number[]>();
  const predecessors = new Map<number, number[]>();
  for (const block of blocks) {
    const targets = terminatorTargets(block.terminator)
      .map((target) => resolve(target))
      .filter((target): target is number => target !== undefined && byId.has(target));
    const unique = [...new Set(targets)];
    successors.set(block.id, unique);
    for (const target of unique) {
      const list = predecessors.get(target);
      if (list === undefined) predecessors.set(target, [block.id]);
      else list.push(block.id);
    }
  }
  for (const entry of options.exceptions ?? []) {
    if (entry.catchBlock === null) continue;
    for (const block of blocks) {
      if (block.id < entry.tryStartBlock || block.id > entry.tryEndBlock) continue;
      for (const target of [entry.catchBlock, entry.finallyBlock]) {
        if (target === null || !byId.has(target)) continue;
        successors.get(block.id)!.push(target);
        const list = predecessors.get(target);
        if (list === undefined) predecessors.set(target, [block.id]);
        else list.push(block.id);
      }
    }
  }

  // Def-use lists.
  const defs = new Map<number, DataflowSite[]>();
  const uses = new Map<number, DataflowSite[]>();
  for (const block of blocks) {
    block.ops.forEach((op, opIndex) => {
      const site = { blockId: block.id, opIndex };
      for (const slot of new Set(readSlotsOf(op))) addSite(uses, slot, site);
      for (const slot of new Set(writeSlotsOf(op))) addSite(defs, slot, site);
    });
    const termSite = { blockId: block.id, opIndex: -1 };
    for (const slot of new Set(readTerminatorSlots(block.terminator))) {
      addSite(uses, slot, termSite);
    }
    for (const slot of new Set(writeTerminatorSlots(block.terminator))) {
      addSite(defs, slot, termSite);
    }
  }

  // Liveness fixpoint.
  const liveIn = new Map<number, Set<number>>();
  const liveOut = new Map<number, Set<number>>();
  const usesOf = new Map<number, Set<number>>();
  const killsOf = new Map<number, Set<number>>();
  for (const block of blocks) {
    usesOf.set(block.id, useBeforeDef(block));
    killsOf.set(block.id, definedSlots(block));
    liveIn.set(block.id, new Set());
    liveOut.set(block.id, new Set());
  }
  let liveChanged = true;
  while (liveChanged) {
    liveChanged = false;
    for (const block of blocks) {
      const out = new Set<number>();
      for (const next of successors.get(block.id) ?? []) {
        for (const slot of liveIn.get(next)!) out.add(slot);
      }
      const inSet = new Set(usesOf.get(block.id)!);
      for (const slot of out) {
        if (!killsOf.get(block.id)!.has(slot)) inSet.add(slot);
      }
      if (!sameSet(liveOut.get(block.id)!, out)) {
        liveOut.set(block.id, out);
        liveChanged = true;
      }
      if (!sameSet(liveIn.get(block.id)!, inSet)) {
        liveIn.set(block.id, inSet);
        liveChanged = true;
      }
    }
  }

  // Forward must analysis. Roots (a chosen entry plus blocks without local
  // predecessors) start empty because their incoming values cross a mesh
  // boundary; every other block starts at TOP and is refined by predecessors.
  const slotCount =
    options.slotCount ??
    Math.max(0, ...[...defs.keys(), ...uses.keys()].map((slot) => slot + 1));
  const top = (): Map<number, SlotFact> => {
    const map = new Map<number, SlotFact>();
    for (let slot = 0; slot < slotCount; slot++) map.set(slot, { int32: true });
    return map;
  };
  const roots = new Set(blocks.filter((block) => (predecessors.get(block.id)?.length ?? 0) === 0).map((block) => block.id));
  if (options.entryBlockId !== undefined && byId.has(options.entryBlockId)) {
    roots.add(options.entryBlockId);
  }
  if (roots.size === 0) roots.add(blocks[0]!.id);
  const entries = new Map<number, Map<number, SlotFact>>();
  for (const block of blocks) {
    entries.set(block.id, roots.has(block.id) ? new Map() : top());
  }
  const reachable = new Set<number>();
  const queue = [...roots];
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    for (const next of successors.get(id) ?? []) {
      if (!reachable.has(next)) queue.push(next);
    }
  }
  const exits = new Map<number, Map<number, SlotFact>>();
  for (const block of blocks) {
    exits.set(block.id, roots.has(block.id) ? new Map() : top());
  }
  const sameFacts = (
    a: ReadonlyMap<number, SlotFact>,
    b: ReadonlyMap<number, SlotFact>,
  ): boolean => {
    if (a.size !== b.size) return false;
    for (const [slot, fact] of a) {
      const other = b.get(slot);
      if (other === undefined) return false;
      if (fact.int32 !== other.int32 || fact.constant !== other.constant) return false;
    }
    return true;
  };
  let factChanged = true;
  while (factChanged) {
    factChanged = false;
    for (const block of blocks) {
      if (!reachable.has(block.id)) continue;
      const predList = [
        ...new Set(
          (predecessors.get(block.id) ?? []).filter((pred) => reachable.has(pred)),
        ),
      ];
      let entry: Map<number, SlotFact>;
      if (roots.has(block.id) || predList.length === 0) {
        entry = new Map();
      } else {
        entry = top();
        for (const pred of predList) {
          meetInto(entry, exits.get(pred) ?? new Map());
        }
      }
      if (!sameFacts(entry, entries.get(block.id)!)) {
        entries.set(block.id, entry);
        factChanged = true;
      }
      const state = new Map(entry);
      for (const op of block.ops) applyOp(op, state, moduleConstants);
      for (const slot of writeTerminatorSlots(block.terminator)) state.delete(slot);
      if (!sameFacts(state, exits.get(block.id)!)) {
        exits.set(block.id, state);
        factChanged = true;
      }
    }
  }

  // Replay reachable blocks from their final entry states and aggregate the
  // facts of every definition site.
  const defFacts = new Map<number, SlotFact[]>();
  const before = new Map<number, Map<number, ReadonlyMap<number, SlotFact>>>();
  for (const block of blocks) {
    if (!reachable.has(block.id)) continue;
    const state = new Map(entries.get(block.id)!);
    const blockBefore = new Map<number, ReadonlyMap<number, SlotFact>>();
    block.ops.forEach((op, opIndex) => {
      blockBefore.set(opIndex, new Map(state));
      const fact = resultFact(op, state, moduleConstants);
      for (const slot of writeSlotsOf(op)) {
        const list = defFacts.get(slot);
        if (list === undefined) defFacts.set(slot, [fact ?? { int32: false }]);
        else list.push(fact ?? { int32: false });
      }
      applyOp(op, state, moduleConstants);
    });
    blockBefore.set(-1, new Map(state));
    before.set(block.id, blockBefore);
  }
  const int32Slots = new Set<number>();
  const constants = new Map<number, number>();
  for (const [slot, facts] of defFacts) {
    if (facts.length === 0 || !facts.every((fact) => fact.int32)) continue;
    int32Slots.add(slot);
    const first = facts[0]!.constant;
    if (first !== undefined && facts.every((fact) => fact.constant === first)) {
      constants.set(slot, first);
    }
  }

  return {
    blocks: new Map(
      blocks.map((block) => [
        block.id,
        { liveIn: liveIn.get(block.id)!, liveOut: liveOut.get(block.id)! },
      ]),
    ),
    defs,
    uses,
    entries,
    before,
    int32Slots,
    constants,
  };
}
