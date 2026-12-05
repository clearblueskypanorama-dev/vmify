import type { VmFunction, VmProgram } from '../runtime/types.js';
import { hasChaosEngine } from '../runtime/chaos/registry.js';
import { plainNodeCodes } from '../runtime/pool.js';
import {
  dynamicSuperopSize,
  dynamicSuperopSpec,
  type DynamicSuperopSpec,
} from './dynamic-superops.js';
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
  | 'slot_read_before_write'
  | 'bad_mesh_target'
  | 'chaos_contract';

export interface ValidationIssue {
  fnId: number;
  pc: number;
  code: ValidationCode;
  message: string;
}

export interface ValidateOptions {
  /** Structural checks only; skip the definitely-assigned slot dataflow. */
  skipDataflow?: boolean;
  /** Total function count of the owning program when validating a single function in isolation. */
  functionCount?: number;
  /** Fused handler table (`M3.3`); defaults to `program.superops`. */
  superops?: readonly DynamicSuperopSpec[];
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
  if (program.functions.some((fn) => fn.physical === true)) {
    throw new RangeError(
      'validateProgram requires logical opcodes; validate before remapProgramOpcodes',
    );
  }
  const issues: ValidationIssue[] = [];
  const superops = options.superops ?? program.superops;
  program.functions.forEach((fn, fnId) => {
    checkFunctionShape(fn, fnId, issues);
    const codes =
      fn.nodes !== undefined && fn.nodes.length > 0 ? plainNodeCodes(fn, fnId) : undefined;
    const views: CodeView[] =
      fn.nodes !== undefined && fn.nodes.length > 0
        ? fn.nodes.map((node, nodeIndex) => ({
            code: codes![nodeIndex]!,
            consts: node.consts,
            blocks: node.blocks,
            handlers: node.handlers,
            nodeIndex,
          }))
        : [
            {
              code: fn.code,
              consts: fn.consts,
              blocks: fn.blocks,
              handlers: fn.handlers,
              nodeIndex: null,
            },
          ];
    for (const view of views) {
      if (view.code.length === 0) {
        issues.push({ fnId, pc: 0, code: 'empty_code', message: 'function has no instructions' });
        continue;
      }
      const decoded = decode(view.code, fnId, issues, superops);
      if (decoded === undefined) continue;
      const functionCount = options.functionCount ?? program.functions.length;
      checkOperands(functionCount, fn, fnId, view, decoded, issues, superops);
      checkHandlers(fn, fnId, view, decoded, issues, superops);
      checkFallThrough(fnId, decoded, issues, superops);
      // A mesh node's entry state comes from another node, so local definite
      // assignment cannot prove it. Structural checks above still run.
      if (options.skipDataflow !== true && view.nodeIndex === null) {
        checkDefiniteAssignment(fn, fnId, view.code, decoded, issues, superops);
      }
    }
    checkChaosShape(fn, fnId, views, issues, superops);
    checkRollingShape(fn, fnId, views, issues, superops);
  });
  return issues;
}

/**
 * Rolling Fetch preconditions (`V2-8c` c-3, defense in depth): a masked node
 * needs a root key, no plain `MESH_JUMP`, no cross-node catch, and every chaos
 * hop must carry a key ticket (`mesh/rolling.ts` enforces the same rules when
 * it applies the mask).
 */
function checkRollingShape(
  fn: VmFunction,
  fnId: number,
  views: readonly CodeView[],
  issues: ValidationIssue[],
  superops: readonly DynamicSuperopSpec[] | undefined,
): void {
  const nodes = fn.nodes ?? [];
  if (nodes.length === 0 || !nodes.some((node) => node.rolling === true)) return;
  if (fn.rootKey === undefined) {
    issues.push({
      fnId,
      pc: 0,
      code: 'chaos_contract',
      message: 'rolling function has no root key',
    });
  }
  if (
    (fn.nodes ?? []).some((node) =>
      node.handlers.some((handler) => handler.catchNode !== undefined),
    )
  ) {
    issues.push({
      fnId,
      pc: 0,
      code: 'chaos_contract',
      message: 'rolling function has a cross-node catch handler',
    });
  }
  for (const edge of fn.chaos ?? []) {
    if (edge.hops.some((hop) => hop.key === undefined)) {
      issues.push({
        fnId,
        pc: 0,
        code: 'chaos_contract',
        message: 'rolling function has an unkeyed chaos hop',
      });
      break;
    }
  }
  for (const view of views) {
    const code = view.code;
    let pc = 0;
    while (pc < code.length) {
      const op = code[pc]!;
      if (definitionOf(op) === undefined && dynamicSuperopSpec(superops, op) === undefined) {
        return;
      }
      if (op === Op.MESH_JUMP) {
        issues.push({
          fnId,
          pc,
          code: 'chaos_contract',
          message: 'rolling function keeps a plain MESH_JUMP',
        });
        return;
      }
      pc += instructionSize(op, superops);
    }
  }
}

/**
 * Chaos functions are all-or-nothing: a function either crosses nodes through
 * `CHAOS_JUMP` edges or through plain `MESH_JUMP`, never both. The check also
 * keeps the runtime `% nodes.length`/`% code.length` masks away from zero and
 * rejects edge ids the trampoline could not resolve.
 */
function checkChaosShape(
  fn: VmFunction,
  fnId: number,
  views: readonly CodeView[],
  issues: ValidationIssue[],
  superops: readonly DynamicSuperopSpec[] | undefined,
): void {
  const chaos = fn.chaos;
  const hasChaos = chaos !== undefined && chaos.length > 0;
  if (hasChaos) {
    if (fn.nodes === undefined || fn.nodes.length === 0) {
      issues.push({
        fnId,
        pc: 0,
        code: 'chaos_contract',
        message: 'function has chaos edges but no mesh nodes',
      });
    }
    for (const node of fn.nodes ?? []) {
      if (node.code.length === 0) {
        issues.push({
          fnId,
          pc: 0,
          code: 'chaos_contract',
          message: `chaos node ${String(node.nodeId)} has no instructions`,
        });
      }
    }
    chaos.forEach((edge, edgeId) => {
      if (edge.hops.length === 0) {
        issues.push({
          fnId,
          pc: 0,
          code: 'chaos_contract',
          message: `chaos edge ${String(edgeId)} has no hops`,
        });
      }
      for (const hop of edge.hops) {
        if (!hasChaosEngine(hop.engine)) {
          issues.push({
            fnId,
            pc: 0,
            code: 'chaos_contract',
            message: `chaos edge ${String(edgeId)} uses engine ${String(hop.engine)}`,
          });
        }
      }
    });
  }

  let meshJumps = 0;
  let chaosJumps = 0;
  for (const view of views) {
    const code = view.code;
    let pc = 0;
    while (pc < code.length) {
      const op = code[pc]!;
      if (definitionOf(op) === undefined && dynamicSuperopSpec(superops, op) === undefined) {
        return;
      }
      if (op === Op.MESH_JUMP) meshJumps++;
      if (op === Op.CHAOS_JUMP) {
        chaosJumps++;
        const edgeId = code[pc + 1]!;
        if (!hasChaos || edgeId >= (chaos?.length ?? 0)) {
          issues.push({
            fnId,
            pc,
            code: 'chaos_contract',
            message: `CHAOS_JUMP edge ${String(edgeId)} has no chaos entry`,
          });
        }
      }
      pc += instructionSize(op, superops);
    }
  }
  if (hasChaos && meshJumps > 0) {
    issues.push({
      fnId,
      pc: 0,
      code: 'chaos_contract',
      message: `chaos function also emits ${String(meshJumps)} MESH_JUMP`,
    });
  }
  if (!hasChaos && chaosJumps > 0) {
    issues.push({
      fnId,
      pc: 0,
      code: 'chaos_contract',
      message: `function emits ${String(chaosJumps)} CHAOS_JUMP without a chaos table`,
    });
  }
}

interface CodeView {
  code: Uint16Array;
  consts: readonly unknown[];
  blocks: VmFunction['blocks'];
  handlers: VmFunction['handlers'];
  /** null for single-node functions. */
  nodeIndex: number | null;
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
  superops: readonly DynamicSuperopSpec[] | undefined,
): DecodedInstruction[] | undefined {
  const decoded: DecodedInstruction[] = [];
  let pc = 0;
  while (pc < code.length) {
    const op = code[pc]!;
    const spec = dynamicSuperopSpec(superops, op);
    if (spec === undefined && definitionOf(op) === undefined) {
      issues.push({ fnId, pc, code: 'unknown_opcode', message: `unknown opcode ${String(op)}` });
      return undefined;
    }
    const size = spec === undefined ? instructionSize(op) : dynamicSuperopSize(spec);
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
  functionCount: number,
  fn: VmFunction,
  fnId: number,
  view: CodeView,
  decoded: readonly DecodedInstruction[],
  issues: ValidationIssue[],
  superops: readonly DynamicSuperopSpec[] | undefined,
): void {
  const boundaries = new Set(decoded.map((instruction) => instruction.pc));
  for (const instruction of decoded) {
    const definition = definitionOf(instruction.op);
    const spec = dynamicSuperopSpec(superops, instruction.op);
    const operands = definition?.operands ?? spec?.operands;
    if (operands !== undefined) {
      operands.forEach((kind, index) => {
        const word = view.code[instruction.pc + 1 + index]!;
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
          if (word >= view.consts.length) {
            issues.push({
              fnId,
              pc: instruction.pc,
              code: 'const_out_of_range',
              message: `const index ${String(word)} >= consts ${String(view.consts.length)}`,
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
    }

    if (instruction.op === Op.CALL_DIRECT) {
      const callee = view.code[instruction.pc + 2]!;
      const argCount = view.code[instruction.pc + 3]!;
      const argStart = view.code[instruction.pc + 4]!;
      if (callee >= functionCount) {
        issues.push({
          fnId,
          pc: instruction.pc,
          code: 'call_target_out_of_range',
          message: `callee ${String(callee)} >= functions ${String(functionCount)}`,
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

    if (instruction.op === Op.MESH_JUMP) {
      checkMeshTarget(fn, fnId, view, instruction, issues, superops);
    }
  }
}

function checkMeshTarget(
  fn: VmFunction,
  fnId: number,
  view: CodeView,
  instruction: DecodedInstruction,
  issues: ValidationIssue[],
  superops: readonly DynamicSuperopSpec[] | undefined,
): void {
  if (view.nodeIndex === null) {
    issues.push({
      fnId,
      pc: instruction.pc,
      code: 'bad_mesh_target',
      message: 'MESH_JUMP outside a mesh node',
    });
    return;
  }
  const nodeIndex = view.code[instruction.pc + 1]!;
  const targetPc = view.code[instruction.pc + 2]!;
  const target = fn.nodes?.[nodeIndex];
  if (target === undefined) {
    issues.push({
      fnId,
      pc: instruction.pc,
      code: 'bad_mesh_target',
      message: `mesh node ${String(nodeIndex)} >= nodes ${String(fn.nodes?.length ?? 0)}`,
    });
    return;
  }
  if (!isInstructionBoundary(target.code, targetPc, superops)) {
    issues.push({
      fnId,
      pc: instruction.pc,
      code: 'bad_mesh_target',
      message: `mesh target ${String(nodeIndex)}:${String(targetPc)} is not an instruction boundary`,
    });
  }
}

function checkHandlers(
  fn: VmFunction,
  fnId: number,
  view: CodeView,
  decoded: readonly DecodedInstruction[],
  issues: ValidationIssue[],
  superops: readonly DynamicSuperopSpec[] | undefined,
): void {
  const handlers = view.handlers;
  if (handlers === undefined || handlers.length === 0) return;
  const boundaries = new Set(decoded.map((instruction) => instruction.pc));
  for (const handler of handlers) {
    if (handler.catchSlot !== null && handler.catchSlot >= fn.slotCount) {
      issues.push({
        fnId,
        pc: 0,
        code: 'slot_out_of_range',
        message: `handler catchSlot ${String(handler.catchSlot)} >= slotCount ${String(fn.slotCount)}`,
      });
    }
    if (handler.catchNode !== undefined) {
      if (view.nodeIndex === null) {
        issues.push({
          fnId,
          pc: 0,
          code: 'bad_mesh_target',
          message: 'handler catchNode outside a mesh node',
        });
        continue;
      }
      const target = fn.nodes?.[handler.catchNode];
      if (target === undefined) {
        issues.push({
          fnId,
          pc: 0,
          code: 'bad_mesh_target',
          message: `handler catchNode ${String(handler.catchNode)} >= nodes ${String(fn.nodes?.length ?? 0)}`,
        });
        continue;
      }
      if (!isInstructionBoundary(target.code, handler.catchOffset, superops)) {
        issues.push({
          fnId,
          pc: 0,
          code: 'bad_mesh_target',
          message: `handler target ${String(handler.catchNode)}:${String(handler.catchOffset)} is not an instruction boundary`,
        });
      }
      continue;
    }
    if (!boundaries.has(handler.catchOffset)) {
      issues.push({
        fnId,
        pc: 0,
        code: 'bad_branch_target',
        message: `handler catchOffset ${String(handler.catchOffset)} is not an instruction boundary`,
      });
    }
  }
}

function isInstructionBoundary(
  code: Uint16Array,
  pc: number,
  superops?: readonly DynamicSuperopSpec[],
): boolean {
  let at = 0;
  while (at < code.length) {
    if (at === pc) return true;
    const op = code[at]!;
    if (definitionOf(op) === undefined && dynamicSuperopSpec(superops, op) === undefined) {
      return false;
    }
    at += instructionSize(op, superops);
  }
  return false;
}

function checkFallThrough(
  fnId: number,
  decoded: readonly DecodedInstruction[],
  issues: ValidationIssue[],
  superops: readonly DynamicSuperopSpec[] | undefined,
): void {
  const last = decoded[decoded.length - 1];
  if (last === undefined) return;
  const flow =
    definitionOf(last.op)?.flow ??
    (dynamicSuperopSpec(superops, last.op) === undefined ? undefined : 'next');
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
  code: Uint16Array,
  decoded: readonly DecodedInstruction[],
  issues: ValidationIssue[],
  superops: readonly DynamicSuperopSpec[] | undefined,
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
    const definition = definitionOf(instruction.op);
    const spec = dynamicSuperopSpec(superops, instruction.op);
    const written = new Set<number>();

    if (spec !== undefined) {
      // Steps run in order inside one instruction, so a later step may read a
      // slot an earlier step just wrote (internal temps stay outside `slots`).
      for (const step of spec.steps) {
        for (const input of step.inputs) {
          if (input.kind !== 'operand') continue;
          const slot = code[pc + 1 + input.index]!;
          if (slot >= fn.slotCount) continue;
          if (written.has(slot)) continue;
          if (!incoming.has(slot)) report(pc, `${String(slot)}:${String(step.op)}`, slot);
        }
        if (step.dst.kind === 'operand') {
          written.add(code[pc + 1 + step.dst.index]!);
        }
      }
    } else if (definition !== undefined) {
      definition.operands.forEach((kind, index) => {
        if (!readsSlot(kind)) return;
        const slot = code[pc + 1 + index]!;
        if (slot >= fn.slotCount) return;
        if (!incoming.has(slot)) report(pc, String(slot), slot);
      });
    }

    if (instruction.op === Op.CALL_DIRECT) {
      const argCount = code[pc + 3]!;
      const argStart = code[pc + 4]!;
      if (argStart + argCount <= fn.slotCount) {
        for (let i = 0; i < argCount; i++) {
          const slot = argStart + i;
          if (!incoming.has(slot)) report(pc, `arg${String(slot)}`, slot);
        }
      }
    }

    const outgoing = new Set(incoming);
    if (definition !== undefined) {
      definition.operands.forEach((kind, index) => {
        if (writesSlot(kind)) outgoing.add(code[pc + 1 + index]!);
      });
    } else {
      for (const slot of written) outgoing.add(slot);
    }

    const previous = outState.get(pc);
    if (previous !== undefined && sameSet(previous, outgoing)) continue;
    outState.set(pc, outgoing);

    const successors =
      definition === undefined ? [pc + instruction.size] : successorsOf(code, instruction, definition);
    for (const successor of successors) {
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
