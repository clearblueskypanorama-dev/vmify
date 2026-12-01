/**
 * Single source of truth for the register VM instruction set.
 *
 * Every opcode is declared once here: its numeric id and the meaning of each
 * operand word. `Op`, `Opcode`, operand kinds, instruction sizes and the
 * validator all derive from this table, so adding an opcode cannot leave a
 * stale size entry or an unhandled switch case behind.
 *
 * Operand kinds:
 * - `W` write slot: the word is a slot index that the handler writes.
 * - `R` read slot: the word is a slot index whose *value* the handler reads.
 * - `N` slot number: the word is a raw slot index, never dereferenced.
 *   (`ARR_NEW.startSlot`, `CALL.argStart`)
 * - `C` constant pool index.
 * - `I` immediate literal (opcode id, argument count).
 * - `T` branch target: word offset of an instruction start.
 *
 * `R` vs `N` is the distinction behind the `LOAD_IDX` bug: the index operand
 * is a read slot, while `CALL.argStart` is a raw slot number.
 */
export type OperandKind = 'W' | 'R' | 'N' | 'C' | 'I' | 'T';

export interface OpDefinition {
  readonly id: number;
  readonly operands: readonly OperandKind[];
}

export const OPS = {
  CONST: { id: 0, operands: ['W', 'C'] },
  MOV: { id: 1, operands: ['W', 'R'] },
  ADD_I32: { id: 2, operands: ['W', 'R', 'R'] },
  SUB_I32: { id: 3, operands: ['W', 'R', 'R'] },
  MUL_I32: { id: 4, operands: ['W', 'R', 'R'] },
  IMUL32: { id: 5, operands: ['W', 'R', 'R'] },
  BIT_AND: { id: 6, operands: ['W', 'R', 'R'] },
  BIT_OR: { id: 7, operands: ['W', 'R', 'R'] },
  BIT_XOR: { id: 8, operands: ['W', 'R', 'R'] },
  SHL: { id: 9, operands: ['W', 'R', 'R'] },
  SHR: { id: 10, operands: ['W', 'R', 'R'] },
  USHR: { id: 11, operands: ['W', 'R', 'R'] },
  LT: { id: 12, operands: ['W', 'R', 'R'] },
  LTE: { id: 13, operands: ['W', 'R', 'R'] },
  GT: { id: 14, operands: ['W', 'R', 'R'] },
  GTE: { id: 15, operands: ['W', 'R', 'R'] },
  SEQ: { id: 16, operands: ['W', 'R', 'R'] },
  LEN: { id: 17, operands: ['W', 'R'] },
  LOAD_IDX: { id: 18, operands: ['W', 'R', 'R'] },
  CALL: { id: 19, operands: ['W', 'I', 'I', 'N'] },
  JMP: { id: 20, operands: ['T'] },
  JMP_IF_FALSE: { id: 21, operands: ['R', 'T'] },
  RET: { id: 22, operands: ['R'] },
  JLT: { id: 23, operands: ['R', 'R', 'T'] },
  JGT: { id: 24, operands: ['R', 'R', 'T'] },
  JSEQ: { id: 25, operands: ['R', 'R', 'T'] },
  JBITNZ: { id: 26, operands: ['R', 'R', 'T'] },
  XOR_USHR: { id: 27, operands: ['W', 'R'] },
  ROTL: { id: 28, operands: ['W', 'R'] },
  ADD_JMP: { id: 29, operands: ['W', 'R', 'T'] },
} as const satisfies Record<string, OpDefinition>;

export type OpName = keyof typeof OPS;
export type Opcode = (typeof OPS)[OpName]['id'];

/** Opcode name to id, derived; do not hand-maintain a second enum. */
export const Op = Object.fromEntries(
  Object.entries(OPS).map(([name, definition]) => [name, definition.id]),
) as { readonly [K in OpName]: (typeof OPS)[K]['id'] };

const BY_ID = new Map<number, OpDefinition>(
  Object.values(OPS).map((definition) => [definition.id, definition]),
);

export function definitionOf(op: number): OpDefinition | undefined {
  return BY_ID.get(op);
}

export function opcodeName(op: number): string {
  const entry = Object.entries(OPS).find(([, definition]) => definition.id === op);
  return entry === undefined ? `op:${String(op)}` : entry[0];
}

/** Word length of an instruction, or 1 for an unknown opcode. */
export function instructionSize(op: number): number {
  const definition = BY_ID.get(op);
  return definition === undefined ? 1 : 1 + definition.operands.length;
}
