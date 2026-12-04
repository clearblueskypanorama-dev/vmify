import type { IrOp, IrTerminator } from './types.js';
import {
  IR_ONLY_ARCHETYPE,
  OP_ARCHETYPE,
  TERMINATOR_ARCHETYPE,
  type Archetype,
} from '../mesh/archetypes.js';

/**
 * Single source of truth for the Canonical IR instruction set (`V2-1`).
 *
 * The physical ISA keeps its own table (`isa/spec.ts`); this table describes
 * IR-level behaviour that the graph partitioner, peephole matcher and the IR
 * oracle need: archetype, purity, 32-bit closure, slot dataflow and contiguous
 * slot windows. `IR_OP_META` is checked against every `IrOp` member at compile
 * time, so adding an IR op without metadata fails the build.
 */

export type ArchetypeKind = Archetype;
export type IrOpName = IrOp['op'];

export interface IrOpMeta {
  /** No throw and no observable side effect (user code, property access). */
  readonly pure: boolean;
  /** Given Int32 inputs, the result is always Int32. */
  readonly int32Closed: boolean;
}

export interface IrOpSpec<K extends IrOpName = IrOpName> {
  readonly archetype: ArchetypeKind;
  readonly pure: boolean;
  readonly int32Closed: boolean;
  readSlots(op: Extract<IrOp, { op: K }>): readonly number[];
  writeSlots(op: Extract<IrOp, { op: K }>): readonly number[];
  /** Contiguous slot window reserved by an operand (`argStartSlot`, `cellStartSlot`). */
  contiguousWindow(
    op: Extract<IrOp, { op: K }>,
  ): { readonly start: number; readonly count: number } | null;
}

export type IrOpSpecTable = { readonly [K in IrOpName]: IrOpSpec<K> };

const IR_OP_META = {
  CONST: { pure: true, int32Closed: false },
  MOV: { pure: true, int32Closed: true },
  LOAD_UNINIT: { pure: true, int32Closed: false },
  CHECK_TDZ: { pure: false, int32Closed: false },
  LOAD_GLOBAL: { pure: false, int32Closed: false },
  TYPEOF_GLOBAL: { pure: true, int32Closed: false },
  STORE_GLOBAL: { pure: false, int32Closed: false },
  CELL_NEW: { pure: false, int32Closed: false },
  CELL_GET: { pure: true, int32Closed: false },
  CELL_SET: { pure: false, int32Closed: false },

  ADD_ANY: { pure: false, int32Closed: false },
  ADD_I32: { pure: true, int32Closed: true },
  SUB_I32: { pure: true, int32Closed: true },
  MUL_I32: { pure: true, int32Closed: true },
  SUB_ANY: { pure: false, int32Closed: false },
  MUL_ANY: { pure: false, int32Closed: false },
  DIV_ANY: { pure: false, int32Closed: false },
  MOD_ANY: { pure: false, int32Closed: false },
  POW_ANY: { pure: false, int32Closed: false },
  BIT_AND: { pure: true, int32Closed: true },
  BIT_OR: { pure: true, int32Closed: true },
  BIT_XOR: { pure: true, int32Closed: true },
  SHL: { pure: true, int32Closed: true },
  SHR: { pure: true, int32Closed: true },
  USHR: { pure: true, int32Closed: true },
  EQ: { pure: false, int32Closed: false },
  NEQ: { pure: false, int32Closed: false },
  SEQ: { pure: false, int32Closed: false },
  SNEQ: { pure: false, int32Closed: false },
  LT: { pure: false, int32Closed: false },
  LTE: { pure: false, int32Closed: false },
  GT: { pure: false, int32Closed: false },
  GTE: { pure: false, int32Closed: false },
  IN: { pure: false, int32Closed: false },
  INSTANCEOF: { pure: false, int32Closed: false },
  NEG: { pure: false, int32Closed: false },
  POS: { pure: false, int32Closed: false },
  NOT: { pure: true, int32Closed: false },
  BIT_NOT: { pure: true, int32Closed: true },
  TYPEOF: { pure: true, int32Closed: false },
  VOID: { pure: true, int32Closed: false },
  INC: { pure: false, int32Closed: false },
  DEC: { pure: false, int32Closed: false },
  POST_INC: { pure: false, int32Closed: false },
  POST_DEC: { pure: false, int32Closed: false },

  OBJ_NEW: { pure: false, int32Closed: false },
  ARR_NEW: { pure: false, int32Closed: false },
  ARR_PUSH: { pure: false, int32Closed: false },
  OBJ_SPREAD: { pure: false, int32Closed: false },
  GET_PROP: { pure: false, int32Closed: false },
  SET_PROP: { pure: false, int32Closed: false },
  DEL_PROP: { pure: false, int32Closed: false },
  GET_KEYS: { pure: false, int32Closed: false },

  GET_THIS: { pure: true, int32Closed: false },
  GET_ARGS: { pure: true, int32Closed: false },
  REQUIRE_OBJECT: { pure: false, int32Closed: false },
  MAKE_CLOSURE: { pure: false, int32Closed: false },
  CALL: { pure: false, int32Closed: false },
  CALL_DIRECT: { pure: false, int32Closed: false },
  MAKE_FUNCTION: { pure: false, int32Closed: false },
  CALL_METHOD: { pure: false, int32Closed: false },
  NEW: { pure: false, int32Closed: false },
  CALL_ARGS: { pure: false, int32Closed: false },
  NEW_ARGS: { pure: false, int32Closed: false },
  SUPER_CALL_ARGS: { pure: false, int32Closed: false },
  NEW_TARGET: { pure: true, int32Closed: false },
  MAKE_CLASS: { pure: false, int32Closed: false },
  GET_SUPER: { pure: false, int32Closed: false },
  CALL_SUPER: { pure: false, int32Closed: false },
  SUPER_CALL: { pure: false, int32Closed: false },
  SET_THIS: { pure: false, int32Closed: false },
  SET_HOME: { pure: false, int32Closed: false },
  REST_ARGS: { pure: false, int32Closed: false },
  ARRAY_REST: { pure: false, int32Closed: false },
  OBJECT_REST: { pure: false, int32Closed: false },
} as const satisfies Record<IrOpName, IrOpMeta>;

function exhaustive(value: never): never {
  throw new RangeError(`unhandled IR op ${JSON.stringify(value)}`);
}

function range(start: number, count: number): readonly number[] {
  const slots: number[] = [];
  for (let index = 0; index < count; index++) slots.push(start + index);
  return slots;
}

/** Slots whose values an IR op reads. Mirrors `countSlotReads` exactly. */
export function readSlotsOf(op: IrOp): readonly number[] {
  switch (op.op) {
    case 'MOV':
    case 'CHECK_TDZ':
    case 'STORE_GLOBAL':
    case 'CELL_NEW':
    case 'CELL_GET':
    case 'NEG':
    case 'POS':
    case 'NOT':
    case 'BIT_NOT':
    case 'TYPEOF':
    case 'VOID':
    case 'GET_KEYS':
    case 'REQUIRE_OBJECT':
    case 'SET_THIS':
      return ['src' in op ? op.src : 'initSrc' in op ? op.initSrc : 'cellSlot' in op ? op.cellSlot : op.obj];
    case 'CELL_SET':
      return [op.cellSlot, op.src];
    case 'INC':
    case 'DEC':
    case 'POST_INC':
    case 'POST_DEC':
      return [op.target];
    case 'ADD_ANY':
    case 'ADD_I32':
    case 'SUB_I32':
    case 'MUL_I32':
    case 'SUB_ANY':
    case 'MUL_ANY':
    case 'DIV_ANY':
    case 'MOD_ANY':
    case 'POW_ANY':
    case 'BIT_AND':
    case 'BIT_OR':
    case 'BIT_XOR':
    case 'SHL':
    case 'SHR':
    case 'USHR':
    case 'EQ':
    case 'NEQ':
    case 'SEQ':
    case 'SNEQ':
    case 'LT':
    case 'LTE':
    case 'GT':
    case 'GTE':
      return [op.a, op.b];
    case 'IN':
      return [op.key, op.obj];
    case 'INSTANCEOF':
      return [op.lhs, op.rhs];
    case 'ARR_NEW':
      return range(op.startSlot, op.count);
    case 'ARR_PUSH':
      return [op.array, op.src];
    case 'OBJ_SPREAD':
      return [op.obj, op.src];
    case 'GET_PROP':
    case 'DEL_PROP':
      return [op.obj, op.key];
    case 'SET_PROP':
      return [op.obj, op.key, op.val];
    case 'MAKE_CLOSURE':
      return range(op.cellStartSlot, op.cellCount);
    case 'CALL':
      return [op.callee, ...range(op.argStartSlot, op.argCount)];
    case 'CALL_DIRECT':
      return range(op.argStartSlot, op.argCount);
    case 'CALL_METHOD':
      return [op.obj, op.key, ...range(op.argStartSlot, op.argCount)];
    case 'NEW':
      return [op.ctor, ...range(op.argStartSlot, op.argCount)];
    case 'CALL_ARGS':
      return [op.callee, op.thisVal, op.args];
    case 'NEW_ARGS':
      return [op.ctor, op.args];
    case 'SUPER_CALL_ARGS':
      return [op.args];
    case 'MAKE_CLASS':
      return [op.ctor, op.parent];
    case 'GET_SUPER':
      return [op.key];
    case 'CALL_SUPER':
      return [op.key, ...range(op.argStartSlot, op.argCount)];
    case 'SUPER_CALL':
      return range(op.argStartSlot, op.argCount);
    case 'SET_HOME':
      return [op.closure, op.home];
    case 'ARRAY_REST':
      return [op.src];
    case 'OBJECT_REST':
      return [op.src, op.exclusions];
    case 'CONST':
    case 'LOAD_UNINIT':
    case 'LOAD_GLOBAL':
    case 'TYPEOF_GLOBAL':
    case 'OBJ_NEW':
    case 'GET_THIS':
    case 'GET_ARGS':
    case 'MAKE_FUNCTION':
    case 'NEW_TARGET':
    case 'REST_ARGS':
      return [];
    default:
      return exhaustive(op);
  }
}

/** Slots an IR op writes. `POST_*` writes both `dst` and the in-place target. */
export function writeSlotsOf(op: IrOp): readonly number[] {
  switch (op.op) {
    case 'CONST':
    case 'MOV':
    case 'LOAD_UNINIT':
    case 'LOAD_GLOBAL':
    case 'TYPEOF_GLOBAL':
    case 'CELL_NEW':
    case 'CELL_GET':
    case 'ADD_ANY':
    case 'ADD_I32':
    case 'SUB_I32':
    case 'MUL_I32':
    case 'SUB_ANY':
    case 'MUL_ANY':
    case 'DIV_ANY':
    case 'MOD_ANY':
    case 'POW_ANY':
    case 'BIT_AND':
    case 'BIT_OR':
    case 'BIT_XOR':
    case 'SHL':
    case 'SHR':
    case 'USHR':
    case 'EQ':
    case 'NEQ':
    case 'SEQ':
    case 'SNEQ':
    case 'LT':
    case 'LTE':
    case 'GT':
    case 'GTE':
    case 'IN':
    case 'INSTANCEOF':
    case 'NEG':
    case 'POS':
    case 'NOT':
    case 'BIT_NOT':
    case 'TYPEOF':
    case 'VOID':
    case 'OBJ_NEW':
    case 'ARR_NEW':
    case 'GET_PROP':
    case 'DEL_PROP':
    case 'GET_KEYS':
    case 'GET_THIS':
    case 'GET_ARGS':
    case 'MAKE_CLOSURE':
    case 'CALL':
    case 'CALL_DIRECT':
    case 'MAKE_FUNCTION':
    case 'CALL_METHOD':
    case 'NEW':
    case 'CALL_ARGS':
    case 'NEW_ARGS':
    case 'SUPER_CALL_ARGS':
    case 'NEW_TARGET':
    case 'MAKE_CLASS':
    case 'GET_SUPER':
    case 'CALL_SUPER':
    case 'SUPER_CALL':
    case 'REST_ARGS':
    case 'ARRAY_REST':
    case 'OBJECT_REST':
      return [op.dst];
    case 'INC':
    case 'DEC':
      return [op.target];
    case 'POST_INC':
    case 'POST_DEC':
      return [op.dst, op.target];
    case 'CELL_SET':
      return [op.cellSlot];
    case 'CHECK_TDZ':
    case 'STORE_GLOBAL':
    case 'ARR_PUSH':
    case 'OBJ_SPREAD':
    case 'SET_PROP':
    case 'REQUIRE_OBJECT':
    case 'SET_THIS':
    case 'SET_HOME':
      return [];
    default:
      return exhaustive(op);
  }
}

/** Slots a terminator reads. */
export function readTerminatorSlots(term: IrTerminator): readonly number[] {
  switch (term.op) {
    case 'JMP_IF_FALSE':
      return [term.condSlot];
    case 'RET':
      return [term.valSlot];
    case 'THROW':
      return [term.errSlot];
    case 'AWAIT':
      return [term.promiseSlot];
    case 'JMP':
    case 'MESH_JUMP':
    case 'END_FINALLY':
      return [];
    default:
      return exhaustive(term);
  }
}

/** Slots a terminator writes. */
export function writeTerminatorSlots(term: IrTerminator): readonly number[] {
  switch (term.op) {
    case 'AWAIT':
      return [term.dstSlot];
    case 'JMP':
    case 'JMP_IF_FALSE':
    case 'MESH_JUMP':
    case 'RET':
    case 'THROW':
    case 'END_FINALLY':
      return [];
    default:
      return exhaustive(term);
  }
}

export function contiguousWindowOf(op: IrOp): { readonly start: number; readonly count: number } | null {
  switch (op.op) {
    case 'ARR_NEW':
      return { start: op.startSlot, count: op.count };
    case 'CALL':
    case 'CALL_DIRECT':
    case 'CALL_METHOD':
    case 'NEW':
    case 'CALL_SUPER':
    case 'SUPER_CALL':
      return { start: op.argStartSlot, count: op.argCount };
    case 'MAKE_CLOSURE':
      return { start: op.cellStartSlot, count: op.cellCount };
    default:
      return null;
  }
}

function archetypeOf(name: IrOpName): ArchetypeKind {
  const archetype = OP_ARCHETYPE[name] ?? IR_ONLY_ARCHETYPE[name as keyof typeof IR_ONLY_ARCHETYPE];
  if (archetype === undefined) {
    throw new RangeError(`IR op ${name} has no archetype`);
  }
  return archetype;
}

export const IR_OPS: IrOpSpecTable = Object.fromEntries(
  (Object.keys(IR_OP_META) as IrOpName[]).map((name) => {
    const meta = IR_OP_META[name];
    return [
      name,
      {
        archetype: archetypeOf(name),
        pure: meta.pure,
        int32Closed: meta.int32Closed,
        readSlots: readSlotsOf,
        writeSlots: writeSlotsOf,
        contiguousWindow: contiguousWindowOf,
      },
    ];
  }),
) as IrOpSpecTable;

/** Runtime list of metadata keys; useful for coverage tests and diagnostics. */
export const IR_OP_META_NAMES = Object.keys(IR_OP_META) as readonly IrOpName[];

/** Terminator archetypes, kept beside the op table so graph passes have one lookup. */
export const IR_TERMINATOR_ARCHETYPE = TERMINATOR_ARCHETYPE;
