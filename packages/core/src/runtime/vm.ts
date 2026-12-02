import { DEFAULT_MAX_CALL_DEPTH } from '../options.js';
import { Op, type Opcode } from './isa.js';

export interface VmFunction {
  code: Uint16Array;
  consts: readonly unknown[];
  slotCount: number;
  /** Slots 0..paramCount-1 hold arguments on entry. */
  paramCount: number;
}

export interface VmProgram {
  functions: readonly VmFunction[];
}

export type SlotFile = unknown[] | Float64Array | Int32Array;

interface Frame {
  fn: VmFunction;
  slots: SlotFile;
  pc: number;
  retDst: number;
}

/**
 * `general` is the production model: JS values, missing parameters as `undefined`.
 * The typed kinds exist only to measure representation alternatives on numeric
 * programs, and `int32` cannot represent uint32 results of `>>>` at all.
 */
export type SlotKind = 'general' | 'number' | 'mixed' | 'float64' | 'int32';

export interface VmRunOptions {
  maxCallDepth?: number;
  /** Optional per-opcode execution counters; omit to keep the timed path clean. */
  counters?: Uint32Array;
  /** Numeric slot backing store. */
  slotKind?: SlotKind;
  /** Object side-table targeted by `LEN`/`LOAD_IDX` handle operands. */
  objects?: readonly unknown[];
}

/**
 * Runs `entryFnId` to completion on a heap-allocated frame stack.
 *
 * Slot files are numeric; objects reach the VM through the `objects` side table,
 * so the element kind stays dense. That is the shape the G-1 ratio measures.
 */
export function runVm(
  program: VmProgram,
  entryFnId: number,
  args: readonly unknown[] = [],
  options: VmRunOptions = {},
): unknown {
  const maxCallDepth = options.maxCallDepth ?? DEFAULT_MAX_CALL_DEPTH;
  const counters = options.counters;
  const objects = options.objects ?? [];
  const slotKind: SlotKind = options.slotKind ?? 'general';
  const frames: Frame[] = [];

  const enter = (fnId: number, fnArgs: readonly unknown[], retDst: number): Frame => {
    const fn = program.functions[fnId];
    if (fn === undefined) {
      throw new RangeError(`Unknown function id ${String(fnId)}`);
    }
    if (frames.length >= maxCallDepth) {
      throw new RangeError('Maximum call stack size exceeded');
    }
    const slots: SlotFile =
      slotKind === 'int32'
        ? new Int32Array(fn.slotCount)
        : slotKind === 'float64'
          ? new Float64Array(fn.slotCount)
          : slotKind === 'mixed'
            ? makeMixedSlotFile(fn.slotCount)
            : slotKind === 'number'
              ? new Array<number>(fn.slotCount).fill(0)
              : new Array<unknown>(fn.slotCount).fill(undefined);
    const copied = Math.min(fnArgs.length, fn.paramCount);
    for (let i = 0; i < copied; i++) {
      slots[i] = fnArgs[i]!;
    }
    const frame: Frame = { fn, slots, pc: 0, retDst };
    frames.push(frame);
    return frame;
  };

  let frame = enter(entryFnId, args, -1);
  let code = frame.fn.code;
  let consts = frame.fn.consts;
  let slots = frame.slots;
  let pc = 0;

  for (;;) {
    const op = code[pc]! as Opcode;
    if (counters !== undefined) {
      counters[op] = (counters[op] ?? 0) + 1;
    }

    switch (op) {
      case Op.CONST: {
        slots[code[pc + 1]!] = consts[code[pc + 2]!] as number;
        pc += 3;
        break;
      }
      case Op.MOV: {
        slots[code[pc + 1]!] = slots[code[pc + 2]!] as number;
        pc += 3;
        break;
      }
      case Op.ADD_I32: {
        slots[code[pc + 1]!] =
          ((slots[code[pc + 2]!] as number) + (slots[code[pc + 3]!] as number)) | 0;
        pc += 4;
        break;
      }
      case Op.SUB_I32: {
        slots[code[pc + 1]!] =
          ((slots[code[pc + 2]!] as number) - (slots[code[pc + 3]!] as number)) | 0;
        pc += 4;
        break;
      }
      case Op.MUL_I32: {
        slots[code[pc + 1]!] =
          ((slots[code[pc + 2]!] as number) * (slots[code[pc + 3]!] as number)) | 0;
        pc += 4;
        break;
      }
      case Op.IMUL32: {
        slots[code[pc + 1]!] = Math.imul(
          slots[code[pc + 2]!] as number,
          slots[code[pc + 3]!] as number,
        );
        pc += 4;
        break;
      }
      case Op.BIT_AND: {
        slots[code[pc + 1]!] =
          (slots[code[pc + 2]!] as number) & (slots[code[pc + 3]!] as number);
        pc += 4;
        break;
      }
      case Op.BIT_OR: {
        slots[code[pc + 1]!] =
          (slots[code[pc + 2]!] as number) | (slots[code[pc + 3]!] as number);
        pc += 4;
        break;
      }
      case Op.BIT_XOR: {
        slots[code[pc + 1]!] =
          (slots[code[pc + 2]!] as number) ^ (slots[code[pc + 3]!] as number);
        pc += 4;
        break;
      }
      case Op.SHL: {
        slots[code[pc + 1]!] =
          (slots[code[pc + 2]!] as number) << (slots[code[pc + 3]!] as number);
        pc += 4;
        break;
      }
      case Op.SHR: {
        slots[code[pc + 1]!] =
          (slots[code[pc + 2]!] as number) >> (slots[code[pc + 3]!] as number);
        pc += 4;
        break;
      }
      case Op.USHR: {
        slots[code[pc + 1]!] =
          (slots[code[pc + 2]!] as number) >>> (slots[code[pc + 3]!] as number);
        pc += 4;
        break;
      }
      case Op.LT: {
        slots[code[pc + 1]!] =
          (slots[code[pc + 2]!] as number) < (slots[code[pc + 3]!] as number) ? true : false;
        pc += 4;
        break;
      }
      case Op.LTE: {
        slots[code[pc + 1]!] =
          (slots[code[pc + 2]!] as number) <= (slots[code[pc + 3]!] as number) ? true : false;
        pc += 4;
        break;
      }
      case Op.GT: {
        slots[code[pc + 1]!] =
          (slots[code[pc + 2]!] as number) > (slots[code[pc + 3]!] as number) ? true : false;
        pc += 4;
        break;
      }
      case Op.GTE: {
        slots[code[pc + 1]!] =
          (slots[code[pc + 2]!] as number) >= (slots[code[pc + 3]!] as number) ? true : false;
        pc += 4;
        break;
      }
      case Op.SEQ: {
        slots[code[pc + 1]!] =
          (slots[code[pc + 2]!] as number) === (slots[code[pc + 3]!] as number) ? true : false;
        pc += 4;
        break;
      }
      case Op.LEN: {
        const obj = objects[slots[code[pc + 2]!] as number] as { readonly length: number };
        slots[code[pc + 1]!] = obj.length;
        pc += 3;
        break;
      }
      case Op.LOAD_IDX: {
        const obj = objects[slots[code[pc + 2]!] as number] as ArrayLike<number>;
        const index = slots[code[pc + 3]!] as number;
        slots[code[pc + 1]!] = obj[index];
        pc += 4;
        break;
      }
      case Op.CALL: {
        const dst = code[pc + 1]!;
        const fnId = code[pc + 2]!;
        const argCount = code[pc + 3]!;
        const argStart = code[pc + 4]!;
        const callArgs: unknown[] = [];
        for (let i = 0; i < argCount; i++) {
          callArgs.push(slots[argStart + i]);
        }
        frame.pc = pc + 5;
        frame = enter(fnId, callArgs, dst);
        code = frame.fn.code;
        consts = frame.fn.consts;
        slots = frame.slots;
        pc = 0;
        break;
      }
      case Op.JMP: {
        pc = code[pc + 1]!;
        break;
      }
      case Op.JMP_IF_FALSE: {
        // Numeric truthiness matches `if (cond)`: 0, -0 and NaN all take the jump.
        pc = slots[code[pc + 1]!] ? pc + 3 : code[pc + 2]!;
        break;
      }
      case Op.JLT: {
        pc =
          (slots[code[pc + 1]!] as number) < (slots[code[pc + 2]!] as number)
            ? pc + 4
            : code[pc + 3]!;
        break;
      }
      case Op.JGT: {
        pc =
          (slots[code[pc + 1]!] as number) > (slots[code[pc + 2]!] as number)
            ? pc + 4
            : code[pc + 3]!;
        break;
      }
      case Op.JSEQ: {
        pc =
          (slots[code[pc + 1]!] as number) === (slots[code[pc + 2]!] as number)
            ? pc + 4
            : code[pc + 3]!;
        break;
      }
      case Op.JBITNZ: {
        pc =
          ((slots[code[pc + 1]!] as number) & (slots[code[pc + 2]!] as number)) !== 0
            ? code[pc + 3]!
            : pc + 4;
        break;
      }
      case Op.XOR_USHR: {
        const dst = code[pc + 1]!;
        const value = slots[dst] as number;
        slots[dst] = value ^ (value >>> (slots[code[pc + 2]!] as number));
        pc += 3;
        break;
      }
      case Op.ROTL: {
        const dst = code[pc + 1]!;
        const value = slots[dst] as number;
        const k = (slots[code[pc + 2]!] as number) & 31;
        slots[dst] = (value << k) | (value >>> ((32 - k) & 31));
        pc += 3;
        break;
      }
      case Op.ADD_JMP: {
        const dst = code[pc + 1]!;
        slots[dst] = ((slots[dst] as number) + (slots[code[pc + 2]!] as number)) | 0;
        pc = code[pc + 3]!;
        break;
      }
      case Op.RET: {
        const value = slots[code[pc + 1]!];
        frames.pop();
        const caller = frames[frames.length - 1];
        if (caller === undefined) {
          return value;
        }
        caller.slots[frame.retDst] = value;
        frame = caller;
        code = caller.fn.code;
        consts = caller.fn.consts;
        slots = caller.slots;
        pc = caller.pc;
        break;
      }
      default: {
        assertNever(op);
      }
    }
  }
}

function assertNever(value: never): never {
  throw new RangeError(`Unhandled opcode: ${String(value)}`);
}

/** One non-number anywhere makes the whole slot array PACKED_ELEMENTS. */
function makeMixedSlotFile(count: number): number[] {
  const slots = new Array<number>(count).fill(0);
  if (count > 0) {
    (slots as unknown[])[count - 1] = undefined;
  }
  return slots;
}

export function totalInstructions(counters: Uint32Array): number {
  let total = 0;
  for (const count of counters) {
    total += count;
  }
  return total;
}
