/**
 * Single source of truth for the register VM instruction set.
 *
 * Every opcode is declared once here: numeric id, operand meanings and control
 * flow. `Op`, `Opcode`, operand kinds, instruction sizes, the validator tables
 * and the interpreter's exhaustiveness check all derive from this table, so
 * adding an opcode cannot leave a stale size record or an unhandled case behind.
 *
 * Operand kinds:
 * - `W`  write slot: the handler writes this slot.
 * - `R`  read slot: the handler reads the *value* of this slot.
 * - `RW` read-modify-write slot: the handler reads then writes it. Declaring an
 *        in-place update as `W` hides a read-before-write defect.
 * - `N`  slot number: a raw slot index that is never dereferenced
 *        (`CALL.argStart`, `ARR_NEW.startSlot`).
 * - `C`  constant pool index.
 * - `I`  immediate literal.
 * - `T`  branch target: word offset of an instruction start.
 *
 * `R` vs `N` is the distinction behind the `LOAD_IDX` defect: the index operand
 * is a read slot, while `CALL.argStart` is a raw slot number.
 */
export type OperandKind = 'W' | 'R' | 'RW' | 'N' | 'C' | 'I' | 'T';

/** How control leaves an instruction. */
export type ControlFlow = 'next' | 'jump' | 'branch' | 'return' | 'throw';

export interface OpDefinition {
  readonly id: number;
  readonly operands: readonly OperandKind[];
  readonly flow: ControlFlow;
}

export const OPS = {
  CONST: { id: 0, operands: ['W', 'C'], flow: 'next' },
  MOV: { id: 1, operands: ['W', 'R'], flow: 'next' },
  ADD_I32: { id: 2, operands: ['W', 'R', 'R'], flow: 'next' },
  SUB_I32: { id: 3, operands: ['W', 'R', 'R'], flow: 'next' },
  MUL_I32: { id: 4, operands: ['W', 'R', 'R'], flow: 'next' },
  IMUL32: { id: 5, operands: ['W', 'R', 'R'], flow: 'next' },
  BIT_AND: { id: 6, operands: ['W', 'R', 'R'], flow: 'next' },
  BIT_OR: { id: 7, operands: ['W', 'R', 'R'], flow: 'next' },
  BIT_XOR: { id: 8, operands: ['W', 'R', 'R'], flow: 'next' },
  SHL: { id: 9, operands: ['W', 'R', 'R'], flow: 'next' },
  SHR: { id: 10, operands: ['W', 'R', 'R'], flow: 'next' },
  USHR: { id: 11, operands: ['W', 'R', 'R'], flow: 'next' },
  LT: { id: 12, operands: ['W', 'R', 'R'], flow: 'next' },
  LTE: { id: 13, operands: ['W', 'R', 'R'], flow: 'next' },
  GT: { id: 14, operands: ['W', 'R', 'R'], flow: 'next' },
  GTE: { id: 15, operands: ['W', 'R', 'R'], flow: 'next' },
  SEQ: { id: 16, operands: ['W', 'R', 'R'], flow: 'next' },
  LEN: { id: 17, operands: ['W', 'R'], flow: 'next' },
  LOAD_IDX: { id: 18, operands: ['W', 'R', 'R'], flow: 'next' },
  CALL_DIRECT: { id: 19, operands: ['W', 'I', 'I', 'N'], flow: 'next' },
  JMP: { id: 20, operands: ['T'], flow: 'jump' },
  JMP_IF_FALSE: { id: 21, operands: ['R', 'T'], flow: 'branch' },
  RET: { id: 22, operands: ['R'], flow: 'return' },
  JLT: { id: 23, operands: ['R', 'R', 'T'], flow: 'branch' },
  JGT: { id: 24, operands: ['R', 'R', 'T'], flow: 'branch' },
  JSEQ: { id: 25, operands: ['R', 'R', 'T'], flow: 'branch' },
  JBITNZ: { id: 26, operands: ['R', 'R', 'T'], flow: 'branch' },
  XOR_USHR: { id: 27, operands: ['RW', 'R'], flow: 'next' },
  ROTL: { id: 28, operands: ['RW', 'R'], flow: 'next' },
  ADD_JMP: { id: 29, operands: ['RW', 'R', 'T'], flow: 'jump' },
  ADD_ANY: { id: 30, operands: ['W', 'R', 'R'], flow: 'next' },
  SUB_ANY: { id: 31, operands: ['W', 'R', 'R'], flow: 'next' },
  MUL_ANY: { id: 32, operands: ['W', 'R', 'R'], flow: 'next' },
  DIV_ANY: { id: 33, operands: ['W', 'R', 'R'], flow: 'next' },
  MOD_ANY: { id: 34, operands: ['W', 'R', 'R'], flow: 'next' },
  POW_ANY: { id: 35, operands: ['W', 'R', 'R'], flow: 'next' },
  EQ: { id: 36, operands: ['W', 'R', 'R'], flow: 'next' },
  NEQ: { id: 37, operands: ['W', 'R', 'R'], flow: 'next' },
  SNEQ: { id: 38, operands: ['W', 'R', 'R'], flow: 'next' },
  NEG: { id: 39, operands: ['W', 'R'], flow: 'next' },
  POS: { id: 40, operands: ['W', 'R'], flow: 'next' },
  NOT: { id: 41, operands: ['W', 'R'], flow: 'next' },
  BIT_NOT: { id: 42, operands: ['W', 'R'], flow: 'next' },
  TYPEOF: { id: 43, operands: ['W', 'R'], flow: 'next' },
  LOAD_GLOBAL: { id: 44, operands: ['W', 'C'], flow: 'next' },
  STORE_GLOBAL: { id: 45, operands: ['C', 'R', 'I'], flow: 'next' },
  TYPEOF_GLOBAL: { id: 46, operands: ['W', 'C'], flow: 'next' },
  LOAD_UNINIT: { id: 47, operands: ['W'], flow: 'next' },
  CHECK_TDZ: { id: 48, operands: ['R'], flow: 'next' },
  INC: { id: 49, operands: ['RW'], flow: 'next' },
  DEC: { id: 50, operands: ['RW'], flow: 'next' },
  POST_INC: { id: 51, operands: ['W', 'RW'], flow: 'next' },
  POST_DEC: { id: 52, operands: ['W', 'RW'], flow: 'next' },
  THROW: { id: 53, operands: ['R'], flow: 'throw' },
  OBJ_NEW: { id: 54, operands: ['W'], flow: 'next' },
  ARR_NEW: { id: 55, operands: ['W', 'I', 'N'], flow: 'next' },
  GET_PROP: { id: 56, operands: ['W', 'R', 'R'], flow: 'next' },
  SET_PROP: { id: 57, operands: ['R', 'R', 'R', 'I'], flow: 'next' },
  DEL_PROP: { id: 58, operands: ['W', 'R', 'R', 'I'], flow: 'next' },
  IN: { id: 59, operands: ['W', 'R', 'R'], flow: 'next' },
  CALL: { id: 60, operands: ['W', 'R', 'I', 'N'], flow: 'next' },
  CALL_METHOD: { id: 61, operands: ['W', 'R', 'R', 'I', 'N'], flow: 'next' },
  GET_THIS: { id: 62, operands: ['W'], flow: 'next' },
  MAKE_FUNCTION: { id: 63, operands: ['W', 'I'], flow: 'next' },
  CELL_NEW: { id: 64, operands: ['W', 'R'], flow: 'next' },
  CELL_GET: { id: 65, operands: ['W', 'R'], flow: 'next' },
  CELL_SET: { id: 66, operands: ['R', 'R'], flow: 'next' },
  MAKE_CLOSURE: { id: 67, operands: ['W', 'I', 'I', 'N'], flow: 'next' },
  NEW: { id: 68, operands: ['W', 'R', 'I', 'N'], flow: 'next' },
  AWAIT: { id: 69, operands: ['W', 'R', 'T'], flow: 'jump' },
  MAKE_CLASS: { id: 70, operands: ['W', 'R', 'R', 'C'], flow: 'next' },
  GET_SUPER: { id: 71, operands: ['W', 'R'], flow: 'next' },
  CALL_SUPER: { id: 72, operands: ['W', 'R', 'I', 'N'], flow: 'next' },
  SUPER_CALL: { id: 73, operands: ['W', 'I', 'N'], flow: 'next' },
  SET_THIS: { id: 74, operands: ['R'], flow: 'next' },
  SET_HOME: { id: 75, operands: ['R', 'R'], flow: 'next' },
  REST_ARGS: { id: 76, operands: ['W', 'I'], flow: 'next' },
  ARRAY_REST: { id: 77, operands: ['W', 'R', 'I'], flow: 'next' },
  OBJECT_REST: { id: 78, operands: ['W', 'R', 'R'], flow: 'next' },
  ARR_PUSH: { id: 79, operands: ['R', 'R'], flow: 'next' },
  OBJ_SPREAD: { id: 80, operands: ['R', 'R'], flow: 'next' },
  CALL_ARGS: { id: 81, operands: ['W', 'R', 'R', 'R'], flow: 'next' },
  NEW_ARGS: { id: 82, operands: ['W', 'R', 'R'], flow: 'next' },
  SUPER_CALL_ARGS: { id: 83, operands: ['W', 'R'], flow: 'next' },
  GET_ARGS: { id: 84, operands: ['W'], flow: 'next' },
  REQUIRE_OBJECT: { id: 85, operands: ['R'], flow: 'next' },
  NEW_REGEXP: { id: 86, operands: ['W', 'C', 'C'], flow: 'next' },
  /**
   * Switches to another mesh node of the same function while keeping the
   * frame: `node` indexes `VmFunction.nodes`, `pc` is a word offset in that
   * node's code. The source node is unaware of the target's physical layout.
   */
  MESH_JUMP: { id: 87, operands: ['I', 'I'], flow: 'jump' },
  /**
   * Cross-node transfer through a Chaos Canopy edge: `edgeId` indexes
   * `VmFunction.chaos` and `salt16` seeds the first hop. The instruction
   * carries no destination; the trampoline derives it from the final hop's
   * `out32`.
   */
  CHAOS_JUMP: { id: 88, operands: ['I', 'I'], flow: 'jump' },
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

/**
 * Opcodes that may share one merged handler (`V2-5a`). Lives next to the table
 * so `isa/` never has to import `arch/register/` for the merge policy.
 */
export const MERGEABLE: ReadonlySet<number> = new Set([
  // W,R,R (4 words)
  Op.ADD_I32,
  Op.SUB_I32,
  Op.MUL_I32,
  Op.IMUL32,
  Op.BIT_AND,
  Op.BIT_OR,
  Op.BIT_XOR,
  Op.SHL,
  Op.SHR,
  Op.USHR,
  Op.LT,
  Op.LTE,
  Op.GT,
  Op.GTE,
  Op.SEQ,
  Op.ADD_ANY,
  Op.SUB_ANY,
  Op.MUL_ANY,
  Op.DIV_ANY,
  Op.MOD_ANY,
  Op.POW_ANY,
  Op.EQ,
  Op.NEQ,
  Op.SNEQ,
  Op.IN,
  // W,R (3 words)
  Op.MOV,
  Op.NEG,
  Op.POS,
  Op.NOT,
  Op.BIT_NOT,
  Op.CELL_NEW,
  // W,C (3 words)
  Op.CONST,
  Op.LOAD_GLOBAL,
  Op.TYPEOF_GLOBAL,
  // W (2 words)
  Op.LOAD_UNINIT,
  Op.GET_THIS,
  Op.OBJ_NEW,
]);

/** Merge signature of an opcode, or `undefined` when it cannot share a handler. */
export function mergeSignatureOf(op: number): string | undefined {
  if (!MERGEABLE.has(op)) return undefined;
  return definitionOf(op)?.operands.join(',');
}

export function opcodeName(op: number): string {
  const entry = Object.entries(OPS).find(([, definition]) => definition.id === op);
  return entry === undefined ? `op:${String(op)}` : entry[0];
}

/** Word length of an instruction, or 1 for an unknown opcode. */
export function instructionSize(
  op: number,
  superops?: readonly { readonly id: number; readonly operands: readonly OperandKind[] }[],
): number {
  if (superops !== undefined && op >= 128) {
    const spec = superops.find((entry) => entry.id === op);
    if (spec !== undefined) return 1 + spec.operands.length;
  }
  const definition = BY_ID.get(op);
  return definition === undefined ? 1 : 1 + definition.operands.length;
}

export function readsSlot(kind: OperandKind): boolean {
  return kind === 'R' || kind === 'RW';
}

export function writesSlot(kind: OperandKind): boolean {
  return kind === 'W' || kind === 'RW';
}

export function isSlotOperand(kind: OperandKind): boolean {
  return kind === 'W' || kind === 'R' || kind === 'RW' || kind === 'N';
}
