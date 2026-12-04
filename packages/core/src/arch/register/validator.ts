import type { MeshFunctionGraph } from '../../graph/types.js';
import type { DynamicSuperopSpec } from '../../isa/dynamic-superops.js';
import { Op, isSlotOperand, readsSlot, writesSlot } from '../../isa/spec.js';
import {
  validateProgram,
  type ValidationIssue,
} from '../../isa/validate.js';
import type { CompiledNode } from '../../pipeline/types.js';
import type { VmBlockStart, VmFunction, VmHandler, VmProgram } from '../../runtime/types.js';
import { registerDefinitionOf } from './spec.js';

/**
 * Register payload validation (`V2-3a`).
 *
 * Program-level checks delegate to `isa/validate.ts`, which already covers
 * dataflow and mesh shape. Node-level checks decode one node without assuming
 * the other nodes, so a plugin can validate its own payload before assembly.
 */

export interface RegisterNodePayload {
  readonly code: Uint16Array;
  readonly consts: readonly unknown[];
  readonly blocks: readonly VmBlockStart[];
  readonly handlers: readonly VmHandler[];
  readonly localCount: number;
  readonly paramCount: number;
  readonly capturedSlots: readonly number[];
  readonly superops: readonly DynamicSuperopSpec[];
}

interface Decoded {
  readonly pc: number;
  readonly op: number;
  readonly size: number;
  readonly operands: readonly number[];
}

/** Whole-program validation; this is the gate the compiler runs. */
export function validateRegisterProgram(program: VmProgram): ValidationIssue[] {
  return validateProgram(program);
}

/** Decodes one node and checks operands that do not need sibling nodes. */
export function validateRegisterNode(
  node: CompiledNode<RegisterNodePayload>,
  fn: MeshFunctionGraph,
): ValidationIssue[] {
  const payload = node.payload;
  const issues: ValidationIssue[] = [];
  const code = payload.code;
  if (code.length === 0) {
    issues.push({
      fnId: fn.fnId,
      pc: 0,
      code: 'empty_code',
      message: 'function has no instructions',
    });
    return issues;
  }

  const decoded: Decoded[] = [];
  const boundaries = new Set<number>();
  let pc = 0;
  while (pc < code.length) {
    boundaries.add(pc);
    const op = code[pc]!;
    const definition = registerDefinitionOf(op, payload.superops);
    if (definition === undefined) {
      issues.push({
        fnId: fn.fnId,
        pc,
        code: 'unknown_opcode',
        message: `unknown register opcode ${String(op)}`,
      });
      return issues;
    }
    const size = 1 + definition.operands.length;
    if (pc + size > code.length) {
      issues.push({
        fnId: fn.fnId,
        pc,
        code: 'truncated_instruction',
        message: `instruction at ${String(pc)} runs past the end of the node`,
      });
      return issues;
    }
    const operands: number[] = [];
    for (let offset = 1; offset < size; offset++) operands.push(code[pc + offset]!);
    decoded.push({ pc, op, size, operands });
    pc += size;
  }

  for (const instruction of decoded) {
    const definition = registerDefinitionOf(instruction.op, payload.superops)!;
    instruction.operands.forEach((operand, index) => {
      const kind = definition.operands[index];
      if (kind === undefined) return;
      if (isSlotOperand(kind)) {
        if (operand >= payload.localCount) {
          issues.push({
            fnId: fn.fnId,
            pc: instruction.pc,
            code: 'slot_out_of_range',
            message: `slot ${String(operand)} >= slotCount ${String(payload.localCount)}`,
          });
        }
        return;
      }
      if (kind === 'C') {
        if (operand >= payload.consts.length) {
          issues.push({
            fnId: fn.fnId,
            pc: instruction.pc,
            code: 'const_out_of_range',
            message: `constant ${String(operand)} >= const pool ${String(payload.consts.length)}`,
          });
        }
        return;
      }
      if (kind === 'T') {
        // A MESH_JUMP target lives in another node and cannot be checked here.
        if (instruction.op === Op.MESH_JUMP) return;
        if (!boundaries.has(operand)) {
          issues.push({
            fnId: fn.fnId,
            pc: instruction.pc,
            code: 'bad_branch_target',
            message: `branch target ${String(operand)} is not an instruction start`,
          });
        }
      }
    });
  }

  for (const handler of payload.handlers) {
    if (handler.catchNode !== undefined) continue;
    if (!boundaries.has(handler.catchOffset)) {
      issues.push({
        fnId: fn.fnId,
        pc: handler.catchOffset,
        code: 'bad_branch_target',
        message: `catch offset ${String(handler.catchOffset)} is not an instruction start`,
      });
    }
  }

  return issues;
}

/** Builds the `VmFunction` view of one compiled node for validation. */
export function registerNodeFunction(
  node: CompiledNode<RegisterNodePayload>,
  fn: MeshFunctionGraph,
): VmFunction {
  const payload = node.payload;
  return {
    code: payload.code,
    consts: payload.consts,
    slotCount: payload.localCount,
    paramCount: payload.paramCount,
    capturedSlots: payload.capturedSlots,
    blocks: payload.blocks,
    handlers: payload.handlers,
    isAsync: fn.isAsync,
    isArrow: fn.isArrow,
  };
}

/** Re-exported so architecture plugins share the operand helpers. */
export { readsSlot, writesSlot };
