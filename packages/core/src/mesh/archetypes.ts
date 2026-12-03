import type { IrTerminator } from '../ir/types.js';
import { OPS, type OpName } from '../isa/spec.js';

/**
 * Role archetypes from ADR-0005 §1. The partition below is the canonical
 * 1:1 table in `docs/IR.md §4.8`; the coverage test fails when an opcode is
 * added without an assignment.
 */
export const ARCHETYPES = ['compute', 'data', 'control', 'async'] as const;

export type Archetype = (typeof ARCHETYPES)[number];

/** Stable id used by compiled nodes and the runtime dispatch table. */
export const ARCHETYPE_ID: Readonly<Record<Archetype, number>> = {
  compute: 0,
  data: 1,
  control: 2,
  async: 3,
};

export function archetypeName(id: number): Archetype {
  const name = ARCHETYPES[id];
  if (name === undefined) throw new RangeError(`unknown archetype id ${String(id)}`);
  return name;
}

/**
 * Non-terminator `OPS` (82). Terminators live on the `IrTerminator` axis so a
 * branch opcode is never counted twice.
 */
export const OP_ARCHETYPE: Readonly<Record<string, Archetype>> = {
  CONST: 'compute',
  MOV: 'compute',
  ADD_I32: 'compute',
  SUB_I32: 'compute',
  MUL_I32: 'compute',
  IMUL32: 'compute',
  BIT_AND: 'compute',
  BIT_OR: 'compute',
  BIT_XOR: 'compute',
  SHL: 'compute',
  SHR: 'compute',
  USHR: 'compute',
  LT: 'compute',
  LTE: 'compute',
  GT: 'compute',
  GTE: 'compute',
  SEQ: 'compute',
  LEN: 'compute',
  LOAD_IDX: 'compute',
  ADD_ANY: 'compute',
  SUB_ANY: 'compute',
  MUL_ANY: 'compute',
  DIV_ANY: 'compute',
  MOD_ANY: 'compute',
  POW_ANY: 'compute',
  EQ: 'compute',
  NEQ: 'compute',
  SNEQ: 'compute',
  NEG: 'compute',
  POS: 'compute',
  NOT: 'compute',
  BIT_NOT: 'compute',
  TYPEOF: 'compute',
  INC: 'compute',
  DEC: 'compute',
  POST_INC: 'compute',
  POST_DEC: 'compute',
  JLT: 'compute',
  JGT: 'compute',
  JSEQ: 'compute',
  JBITNZ: 'compute',
  XOR_USHR: 'compute',
  ROTL: 'compute',
  ADD_JMP: 'compute',

  OBJ_NEW: 'data',
  ARR_NEW: 'data',
  ARR_PUSH: 'data',
  OBJ_SPREAD: 'data',
  GET_PROP: 'data',
  SET_PROP: 'data',
  DEL_PROP: 'data',
  IN: 'data',
  NEW_REGEXP: 'data',
  ARRAY_REST: 'data',
  OBJECT_REST: 'data',

  CALL_DIRECT: 'control',
  CALL: 'control',
  CALL_METHOD: 'control',
  CALL_ARGS: 'control',
  NEW: 'control',
  NEW_ARGS: 'control',
  SUPER_CALL_ARGS: 'control',
  GET_SUPER: 'control',
  CALL_SUPER: 'control',
  SUPER_CALL: 'control',
  MAKE_FUNCTION: 'control',
  CELL_NEW: 'control',
  CELL_GET: 'control',
  CELL_SET: 'control',
  MAKE_CLOSURE: 'control',
  MAKE_CLASS: 'control',
  SET_HOME: 'control',
  LOAD_GLOBAL: 'control',
  STORE_GLOBAL: 'control',
  TYPEOF_GLOBAL: 'control',
  LOAD_UNINIT: 'control',
  CHECK_TDZ: 'control',
  GET_THIS: 'control',
  SET_THIS: 'control',
  REST_ARGS: 'control',
  GET_ARGS: 'control',
  REQUIRE_OBJECT: 'control',
  CHAOS_JUMP: 'control',
};

/** `IrOp` variants that have not been lowered to an `OPS` entry yet. */
export const IR_ONLY_ARCHETYPE: Readonly<
  Record<'VOID' | 'INSTANCEOF' | 'GET_KEYS' | 'NEW_TARGET', Archetype>
> = {
  VOID: 'compute',
  INSTANCEOF: 'data',
  GET_KEYS: 'data',
  NEW_TARGET: 'control',
};

export const TERMINATOR_ARCHETYPE: Readonly<Record<IrTerminator['op'], Archetype>> = {
  JMP: 'compute',
  JMP_IF_FALSE: 'compute',
  MESH_JUMP: 'control',
  RET: 'control',
  THROW: 'control',
  AWAIT: 'async',
  END_FINALLY: 'control',
};

/** Archetype for an IR opcode name, or undefined for a terminator/unknown. */
export function opArchetype(name: string): Archetype | undefined {
  const direct = OP_ARCHETYPE[name];
  if (direct !== undefined) return direct;
  return (IR_ONLY_ARCHETYPE as Readonly<Record<string, Archetype>>)[name];
}

export function terminatorArchetype(op: IrTerminator['op']): Archetype {
  return TERMINATOR_ARCHETYPE[op];
}

export function archetypeId(name: string | undefined): number {
  if (name === undefined) return ARCHETYPE_ID.compute;
  return ARCHETYPE_ID[name as Archetype] ?? ARCHETYPE_ID.compute;
}

/** True when the name is a real `OPS` key rather than an IR-only variant. */
export function isOpcodeName(name: string): name is OpName {
  return Object.prototype.hasOwnProperty.call(OPS, name);
}
