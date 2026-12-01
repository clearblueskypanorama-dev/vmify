import type { VmProgram } from '../runtime/vm.js';
import { Op, definitionOf, instructionSize } from './spec.js';

export type ValidationCode =
  | 'unknown_opcode'
  | 'truncated_instruction'
  | 'slot_out_of_range'
  | 'const_out_of_range'
  | 'bad_branch_target'
  | 'fall_through_end'
  | 'arg_window_out_of_range'
  | 'call_target_out_of_range'
  | 'slot_read_before_write';

export interface ValidationIssue {
  fnId: number;
  pc: number;
  code: ValidationCode;
  message: string;
}

export interface ValidateOptions {
  /** Structural checks only; skip the definitely-assigned slot dataflow. */
  skipDataflow?: boolean;
}

interface DecodedInstruction {
  pc: number;
  size: number;
  op: number;
}

const NO_FALLTHROUGH = new Set<number>([Op.JMP, Op.RET]);
const CONDITIONAL_BRANCH = new Set<number>([
  Op.JMP_IF_FALSE,
  Op.JLT,
  Op.JGT,
  Op.JSEQ,
  Op.JBITNZ,
]);

/**
 * Structural validation for assembled programs.
 *
 * Catches the bug classes this project has actually hit: operand meaning
 * (`R` vs `N` range), a missing initializer for a slot that is later read,
 * and branch targets that point into the middle of an instruction.
 */
export function validateProgram(
  program: VmProgram,
  options: ValidateOptions = {},
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  program.functions.forEach((fn, fnId) => {
    const decoded = decode(fn.code, fnId, issues);
    if (decoded === undefined) return;
    checkOperands(program, fn, fnId, decoded, issues);
    checkFallThrough(fn, fnId, decoded, issues);
    if (options.skipDataflow !== true) {
      checkDefiniteAssignment(fn, fnId, decoded, issues);
    }
  });
  return issues;
}

function decode(
  code: Uint16Array,
  fnId: number,
  issues: ValidationIssue[],
): DecodedInstruction[] | undefined {
  const decoded: DecodedInstruction[] = [];
  let pc = 0;
  while (pc < code.length) {
    const op = code[pc]!;
    if (definitionOf(op) === undefined) {
      issues.push({
        fnId,
        pc,
        code: 'unknown_opcode',
        message: `unknown opcode ${String(op)}`,
      });
      return undefined;
    }
    const size = instructionSize(op);
    if (pc + size > code.length) {
      issues.push({
        fnId,
        pc,
        code: 'truncated_instruction',
        message: `instruction at ${String(pc)} needs ${String(size)} words, code ends at ${String(code.length)}`,
      });
      return undefined;
    }
    decoded.push({ pc, size, op });
    pc += size;
  }
  return decoded;
}

function checkOperands(
  program: VmProgram,
  fn: VmProgram['functions'][number],
  fnId: number,
  decoded: readonly DecodedInstruction[],
  issues: ValidationIssue[],
): void {
  const boundaries = new Set(decoded.map((instruction) => instruction.pc));
  for (const instruction of decoded) {
    const definition = definitionOf(instruction.op)!;
    definition.operands.forEach((kind, index) => {
      const word = fn.code[instruction.pc + 1 + index]!;
      switch (kind) {
        case 'W':
        case 'R':
        case 'N': {
          if (word >= fn.slotCount) {
            issues.push({
              fnId,
              pc: instruction.pc,
              code: 'slot_out_of_range',
              message: `${kind} operand ${String(word)} >= slotCount ${String(fn.slotCount)}`,
            });
          }
          break;
        }
        case 'C': {
          if (word >= fn.consts.length) {
            issues.push({
              fnId,
              pc: instruction.pc,
              code: 'const_out_of_range',
              message: `const index ${String(word)} >= consts ${String(fn.consts.length)}`,
            });
          }
          break;
        }
        case 'T': {
          if (!boundaries.has(word)) {
            issues.push({
              fnId,
              pc: instruction.pc,
              code: 'bad_branch_target',
              message: `branch target ${String(word)} is not an instruction boundary`,
            });
          }
          break;
        }
        case 'I':
          break;
      }
    });

    if (instruction.op === Op.CALL) {
      const callee = fn.code[instruction.pc + 2]!;
      const argCount = fn.code[instruction.pc + 3]!;
      const argStart = fn.code[instruction.pc + 4]!;
      if (callee >= program.functions.length) {
        issues.push({
          fnId,
          pc: instruction.pc,
          code: 'call_target_out_of_range',
          message: `callee ${String(callee)} >= functions ${String(program.functions.length)}`,
        });
      }
      if (argStart + argCount > fn.slotCount) {
        issues.push({
          fnId,
          pc: instruction.pc,
          code: 'arg_window_out_of_range',
          message: `arg window ${String(argStart)}..${String(argStart + argCount)} > slotCount ${String(fn.slotCount)}`,
        });
      }
    }
  }
}

function checkFallThrough(
  fn: VmProgram['functions'][number],
  fnId: number,
  decoded: readonly DecodedInstruction[],
  issues: ValidationIssue[],
): void {
  const last = decoded[decoded.length - 1];
  if (last === undefined) return;
  if (!NO_FALLTHROUGH.has(last.op)) {
    issues.push({
      fnId,
      pc: last.pc,
      code: 'fall_through_end',
      message: `execution can fall off the end after ${String(last.pc)}`,
    });
  }
  void fn;
}

function checkDefiniteAssignment(
  fn: VmProgram['functions'][number],
  fnId: number,
  decoded: readonly DecodedInstruction[],
  issues: ValidationIssue[],
): void {
  const byPc = new Map(decoded.map((instruction) => [instruction.pc, instruction]));
  const entry = new Set<number>();
  for (let slot = 0; slot < Math.min(fn.paramCount, fn.slotCount); slot++) {
    entry.add(slot);
  }

  const inState = new Map<number, Set<number>>([[0, entry]]);
  const outState = new Map<number, Set<number>>();
  const reported = new Set<string>();
  const worklist = [0];

  while (worklist.length > 0) {
    const pc = worklist.pop()!;
    const instruction = byPc.get(pc);
    const incoming = inState.get(pc);
    if (instruction === undefined || incoming === undefined) continue;
    const definition = definitionOf(instruction.op)!;

    definition.operands.forEach((kind, index) => {
      if (kind !== 'R') return;
      const slot = fn.code[pc + 1 + index]!;
      if (incoming.has(slot)) return;
      const key = `${String(pc)}:${String(slot)}`;
      if (reported.has(key)) return;
      reported.add(key);
      issues.push({
        fnId,
        pc,
        code: 'slot_read_before_write',
        message: `slot ${String(slot)} is read before a dominating write`,
      });
    });

    if (instruction.op === Op.CALL) {
      const argCount = fn.code[pc + 3]!;
      const argStart = fn.code[pc + 4]!;
      for (let i = 0; i < argCount; i++) {
        const slot = argStart + i;
        if (incoming.has(slot)) continue;
        const key = `${String(pc)}:arg${String(slot)}`;
        if (reported.has(key)) continue;
        reported.add(key);
        issues.push({
          fnId,
          pc,
          code: 'slot_read_before_write',
          message: `call argument slot ${String(slot)} is read before a dominating write`,
        });
      }
    }

    const outgoing = new Set(incoming);
    definition.operands.forEach((kind, index) => {
      if (kind === 'W') outgoing.add(fn.code[pc + 1 + index]!);
    });

    const previous = outState.get(pc);
    if (previous !== undefined && sameSet(previous, outgoing)) continue;
    outState.set(pc, outgoing);

    for (const successor of successorsOf(fn.code, instruction, definition.operands.length)) {
      const existing = inState.get(successor);
      const merged = existing === undefined ? new Set(outgoing) : intersect(existing, outgoing);
      if (existing === undefined || !sameSet(existing, merged)) {
        inState.set(successor, merged);
        worklist.push(successor);
      }
    }
  }
}

function successorsOf(
  code: Uint16Array,
  instruction: DecodedInstruction,
  operandCount: number,
): number[] {
  const { pc, size, op } = instruction;
  const target = code[pc + operandCount]!;
  if (op === Op.JMP) return [target];
  if (CONDITIONAL_BRANCH.has(op)) return [pc + size, target];
  if (op === Op.ADD_JMP) return [target];
  if (op === Op.RET) return [];
  return [pc + size];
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
