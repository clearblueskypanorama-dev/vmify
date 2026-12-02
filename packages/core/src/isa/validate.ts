import type { VmFunction, VmProgram } from '../runtime/vm.js';
import {
  Op,
  type OpDefinition,
  definitionOf,
  instructionSize,
  isSlotOperand,
  readsSlot,
  writesSlot,
} from './spec.js';

export type ValidationCode =
  | 'unknown_opcode'
  | 'truncated_instruction'
  | 'empty_code'
  | 'slot_out_of_range'
  | 'const_out_of_range'
  | 'bad_branch_target'
  | 'fall_through_end'
  | 'arg_window_out_of_range'
  | 'call_target_out_of_range'
  | 'bad_function_shape'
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

/**
 * Structural validation for assembled programs.
 *
 * Catches the bug classes this project has actually hit: operand meaning
 * (`R` vs `N`, `RW` for in-place updates), missing initializers, branch targets
 * that point into the middle of an instruction, and control flow that runs off
 * the end of the code array.
 *
 * `argCount < callee.paramCount` is deliberately not an error: JavaScript fills
 * missing parameters with `undefined`. The numeric spike runtime fills them with
 * zero, which is a Phase 1 semantic gap tracked in the runtime, not here.
 */
export function validateProgram(
  program: VmProgram,
  options: ValidateOptions = {},
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  program.functions.forEach((fn, fnId) => {
    checkFunctionShape(fn, fnId, issues);
    if (fn.code.length === 0) {
      issues.push({ fnId, pc: 0, code: 'empty_code', message: 'function has no instructions' });
      return;
    }
    const decoded = decode(fn.code, fnId, issues);
    if (decoded === undefined) return;
    checkOperands(program, fn, fnId, decoded, issues);
    checkFallThrough(fnId, decoded, issues);
    if (options.skipDataflow !== true) {
      checkDefiniteAssignment(fn, fnId, decoded, issues);
    }
  });
  return issues;
}

function checkFunctionShape(fn: VmFunction, fnId: number, issues: ValidationIssue[]): void {
  const shapeOk =
    Number.isInteger(fn.slotCount) &&
    fn.slotCount > 0 &&
    Number.isInteger(fn.paramCount) &&
    fn.paramCount >= 0 &&
    fn.paramCount <= fn.slotCount;
  if (!shapeOk) {
    issues.push({
      fnId,
      pc: 0,
      code: 'bad_function_shape',
      message: `slotCount ${String(fn.slotCount)} / paramCount ${String(fn.paramCount)} is not a valid frame`,
    });
  }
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
      issues.push({ fnId, pc, code: 'unknown_opcode', message: `unknown opcode ${String(op)}` });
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
  fn: VmFunction,
  fnId: number,
  decoded: readonly DecodedInstruction[],
  issues: ValidationIssue[],
): void {
  const boundaries = new Set(decoded.map((instruction) => instruction.pc));
  for (const instruction of decoded) {
    const definition = definitionOf(instruction.op)!;
    definition.operands.forEach((kind, index) => {
      const word = fn.code[instruction.pc + 1 + index]!;
      if (isSlotOperand(kind)) {
        if (word >= fn.slotCount) {
          issues.push({
            fnId,
            pc: instruction.pc,
            code: 'slot_out_of_range',
            message: `${kind} operand ${String(word)} >= slotCount ${String(fn.slotCount)}`,
          });
        }
        return;
      }
      if (kind === 'C') {
        if (word >= fn.consts.length) {
          issues.push({
            fnId,
            pc: instruction.pc,
            code: 'const_out_of_range',
            message: `const index ${String(word)} >= consts ${String(fn.consts.length)}`,
          });
        }
        return;
      }
      if (kind === 'T' && !boundaries.has(word)) {
        issues.push({
          fnId,
          pc: instruction.pc,
          code: 'bad_branch_target',
          message: `branch target ${String(word)} is not an instruction boundary`,
        });
      }
    });

    if (instruction.op === Op.CALL_DIRECT) {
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
  fnId: number,
  decoded: readonly DecodedInstruction[],
  issues: ValidationIssue[],
): void {
  const last = decoded[decoded.length - 1];
  if (last === undefined) return;
  const flow = definitionOf(last.op)?.flow;
  if (flow === 'next' || flow === 'branch') {
    issues.push({
      fnId,
      pc: last.pc,
      code: 'fall_through_end',
      message: `execution can fall off the end after ${String(last.pc)}`,
    });
  }
}

function checkDefiniteAssignment(
  fn: VmFunction,
  fnId: number,
  decoded: readonly DecodedInstruction[],
  issues: ValidationIssue[],
): void {
  const byPc = new Map(decoded.map((instruction) => [instruction.pc, instruction]));
  const entry = new Set<number>();
  for (let slot = 0; slot < Math.min(fn.paramCount, fn.slotCount); slot++) {
    entry.add(slot);
  }
  // Captured cells are installed by the frame prologue, not by bytecode.
  for (const slot of fn.capturedSlots ?? []) {
    if (slot < fn.slotCount) entry.add(slot);
  }

  const inState = new Map<number, Set<number>>([[0, entry]]);
  const outState = new Map<number, Set<number>>();
  const reported = new Set<string>();
  const queued = new Set<number>([0]);
  const worklist = [0];
  const report = (pc: number, keySuffix: string, slot: number): void => {
    const key = `${String(pc)}:${keySuffix}`;
    if (reported.has(key)) return;
    reported.add(key);
    issues.push({
      fnId,
      pc,
      code: 'slot_read_before_write',
      message: `slot ${String(slot)} is read before a dominating write`,
    });
  };

  while (worklist.length > 0) {
    const pc = worklist.pop()!;
    queued.delete(pc);
    const instruction = byPc.get(pc);
    const incoming = inState.get(pc);
    if (instruction === undefined || incoming === undefined) continue;
    const definition = definitionOf(instruction.op)!;

    definition.operands.forEach((kind, index) => {
      if (!readsSlot(kind)) return;
      const slot = fn.code[pc + 1 + index]!;
      if (slot >= fn.slotCount) return;
      if (!incoming.has(slot)) report(pc, String(slot), slot);
    });

    if (instruction.op === Op.CALL_DIRECT) {
      const argCount = fn.code[pc + 3]!;
      const argStart = fn.code[pc + 4]!;
      if (argStart + argCount <= fn.slotCount) {
        for (let i = 0; i < argCount; i++) {
          const slot = argStart + i;
          if (!incoming.has(slot)) report(pc, `arg${String(slot)}`, slot);
        }
      }
    }

    const outgoing = new Set(incoming);
    definition.operands.forEach((kind, index) => {
      if (writesSlot(kind)) outgoing.add(fn.code[pc + 1 + index]!);
    });

    const previous = outState.get(pc);
    if (previous !== undefined && sameSet(previous, outgoing)) continue;
    outState.set(pc, outgoing);

    for (const successor of successorsOf(fn.code, instruction, definition)) {
      if (!byPc.has(successor)) continue;
      const existing = inState.get(successor);
      const merged = existing === undefined ? new Set(outgoing) : intersect(existing, outgoing);
      if (existing !== undefined && sameSet(existing, merged)) continue;
      inState.set(successor, merged);
      if (!queued.has(successor)) {
        queued.add(successor);
        worklist.push(successor);
      }
    }
  }
}

function successorsOf(
  code: Uint16Array,
  instruction: DecodedInstruction,
  definition: OpDefinition,
): number[] {
  const { pc, size } = instruction;
  const target = code[pc + definition.operands.length]!;
  switch (definition.flow) {
    case 'jump':
      return [target];
    case 'branch':
      return [pc + size, target];
    case 'return':
      return [];
    case 'throw':
      return [];
    case 'next':
      return [pc + size];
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
