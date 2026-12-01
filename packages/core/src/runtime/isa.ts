/**
 * Register VM instruction set for the G-1 dispatcher spike.
 *
 * Words are fixed-width 16-bit (`Uint16Array`) with operands inline:
 *
 *   CONST  dst, constIdx                 (3 words)
 *   MOV    dst, src                      (3)
 *   LEN    dst, obj                      (3)
 *   <alu>  dst, a, b                     (4)
 *   LOAD_IDX dst, obj, idx               (4)
 *   CALL   dst, fnId, argCount, argStart (5)
 *   JMP    target                        (2)
 *   JMP_IF_FALSE cond, target            (3)
 *   RET    src                           (2)
 *
 * The Int32 family is exact JS, not a reinterpretation: ADD_I32/SUB_I32/MUL_I32
 * include the `|0` truncation (`(a * b) | 0`, i.e. double multiply then ToInt32).
 * Bitwise ops need no truncation because JS bitwise operators already return int32.
 * IMUL32 is `Math.imul` and is only valid when the reference is the unshadowed
 * intrinsic.
 *
 * The spike's slots are numeric (`number[]`). General values, out-of-bounds
 * array reads, and null receivers are outside this ISA and stay on the
 * GET_PROP path in the full Phase 1 runtime.
 */
export const Op = {
  CONST: 0,
  MOV: 1,
  ADD_I32: 2,
  SUB_I32: 3,
  MUL_I32: 4,
  IMUL32: 5,
  BIT_AND: 6,
  BIT_OR: 7,
  BIT_XOR: 8,
  SHL: 9,
  SHR: 10,
  USHR: 11,
  LT: 12,
  LTE: 13,
  GT: 14,
  GTE: 15,
  SEQ: 16,
  LEN: 17,
  LOAD_IDX: 18,
  CALL: 19,
  JMP: 20,
  JMP_IF_FALSE: 21,
  RET: 22,
} as const;

export type Opcode = (typeof Op)[keyof typeof Op];

const INSTRUCTION_SIZE: Readonly<Record<Opcode, number>> = {
  [Op.CONST]: 3,
  [Op.MOV]: 3,
  [Op.ADD_I32]: 4,
  [Op.SUB_I32]: 4,
  [Op.MUL_I32]: 4,
  [Op.IMUL32]: 4,
  [Op.BIT_AND]: 4,
  [Op.BIT_OR]: 4,
  [Op.BIT_XOR]: 4,
  [Op.SHL]: 4,
  [Op.SHR]: 4,
  [Op.USHR]: 4,
  [Op.LT]: 4,
  [Op.LTE]: 4,
  [Op.GT]: 4,
  [Op.GTE]: 4,
  [Op.SEQ]: 4,
  [Op.LEN]: 3,
  [Op.LOAD_IDX]: 4,
  [Op.CALL]: 5,
  [Op.JMP]: 2,
  [Op.JMP_IF_FALSE]: 3,
  [Op.RET]: 2,
};

export function instructionSize(op: number): number {
  return INSTRUCTION_SIZE[op as Opcode] ?? 1;
}
