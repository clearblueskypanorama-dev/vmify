import { DEFAULT_MAX_CALL_DEPTH } from '../options.js';
import type { BinaryOp } from './encode.js';
import { Op } from './isa.js';

/**
 * Packed decode variant of the word encoding.
 *
 * Every instruction occupies a fixed two-word record in a `Uint32Array`:
 *   w0 = opcode | a << 8 | b << 16 | c << 24
 *   w1 = branch target word offset, or the 4th operand (CALL argStart)
 *
 * Compared with the 16-bit stream this removes per-case `pc += k` increments and
 * collapses several operand loads into one word load. The cost is a hard 8-bit
 * limit on slot indices, constant indices and operand counts.
 *
 * Only the opcodes below are implemented; this file exists to measure the
 * encoding, not to ship. Unsupported opcodes throw rather than misbehave.
 */
export const PACKED_STRIDE = 2;
const MAX_OPERAND = 0xff;

export interface PackedFunction {
  code: Uint32Array;
  consts: readonly unknown[];
  slotCount: number;
}

export interface PackedProgram {
  functions: readonly PackedFunction[];
}

export class PackedAssembler {
  private readonly words: number[] = [];
  private readonly consts: unknown[] = [];
  private readonly labels = new Map<number, number>();
  private readonly fixups: { at: number; label: number }[] = [];
  private nextLabelId = 0;

  constructor(private readonly slotCount: number) {}

  label(): number {
    return this.nextLabelId++;
  }

  place(labelId: number): this {
    this.labels.set(labelId, this.words.length);
    return this;
  }

  loadConst(dst: number, value: number): this {
    return this.emit(Op.CONST, dst, this.constantIndex(value));
  }

  move(dst: number, src: number): this {
    return this.emit(Op.MOV, dst, src);
  }

  bin(op: BinaryOp, dst: number, a: number, b: number): this {
    return this.emit(Op[op], dst, a, b);
  }

  len(dst: number, obj: number): this {
    return this.emit(Op.LEN, dst, obj);
  }

  loadIdx(dst: number, obj: number, idx: number): this {
    return this.emit(Op.LOAD_IDX, dst, obj, idx);
  }

  ret(src: number): this {
    return this.emit(Op.RET, src);
  }

  call(dst: number, fnId: number, argCount: number, argStart: number): this {
    this.words.push(pack(Op.CALL, dst, fnId, argCount), argStart);
    return this;
  }

  xorUshr(dst: number, shift: number): this {
    return this.emit(Op.XOR_USHR, dst, shift);
  }

  rotl(dst: number, shift: number): this {
    return this.emit(Op.ROTL, dst, shift);
  }

  jump(labelId: number): this {
    return this.emitBranch(Op.JMP, 0, 0, labelId);
  }

  jumpIfFalse(cond: number, labelId: number): this {
    return this.emitBranch(Op.JMP_IF_FALSE, cond, 0, labelId);
  }

  jlt(a: number, b: number, labelId: number): this {
    return this.emitBranch(Op.JLT, a, b, labelId);
  }

  jgt(a: number, b: number, labelId: number): this {
    return this.emitBranch(Op.JGT, a, b, labelId);
  }

  jseq(a: number, b: number, labelId: number): this {
    return this.emitBranch(Op.JSEQ, a, b, labelId);
  }

  jbitnz(a: number, b: number, labelId: number): this {
    return this.emitBranch(Op.JBITNZ, a, b, labelId);
  }

  addJmp(dst: number, src: number, labelId: number): this {
    return this.emitBranch(Op.ADD_JMP, dst, src, labelId);
  }

  finish(): PackedFunction {
    for (const fixup of this.fixups) {
      const target = this.labels.get(fixup.label);
      if (target === undefined) {
        throw new Error(`Unresolved label ${String(fixup.label)}`);
      }
      this.words[fixup.at] = target;
    }
    return { code: Uint32Array.from(this.words), consts: this.consts, slotCount: this.slotCount };
  }

  private emit(op: number, a = 0, b = 0, c = 0): this {
    this.words.push(pack(op, a, b, c), 0);
    return this;
  }

  private emitBranch(op: number, a: number, b: number, labelId: number): this {
    this.words.push(pack(op, a, b, 0), 0);
    this.fixups.push({ at: this.words.length - 1, label: labelId });
    return this;
  }

  private constantIndex(value: unknown): number {
    const existing = this.consts.findIndex((entry) => Object.is(entry, value));
    if (existing >= 0) return existing;
    if (this.consts.length > MAX_OPERAND) {
      throw new RangeError('Packed encoding allows at most 256 constants');
    }
    this.consts.push(value);
    return this.consts.length - 1;
  }
}

function pack(op: number, a: number, b: number, c: number): number {
  for (const operand of [a, b, c]) {
    if (!Number.isInteger(operand) || operand < 0 || operand > MAX_OPERAND) {
      throw new RangeError(`Packed operand out of range: ${String(operand)}`);
    }
  }
  return (op | (a << 8) | (b << 16) | (c << 24)) >>> 0;
}

interface PackedFrame {
  fn: PackedFunction;
  slots: number[];
  pc: number;
  retDst: number;
}

/**
 * Interpreter for the packed encoding. Mirrors `runVm` semantics for the
 * supported opcode subset.
 */
export function runVmPacked(
  program: PackedProgram,
  entryFnId: number,
  args: readonly number[] = [],
  options: { maxCallDepth?: number; objects?: readonly unknown[]; counters?: Uint32Array } = {},
): number {
  const maxCallDepth = options.maxCallDepth ?? DEFAULT_MAX_CALL_DEPTH;
  const objects = options.objects ?? [];
  const counters = options.counters;
  const frames: PackedFrame[] = [];

  const enter = (fnId: number, fnArgs: readonly number[], retDst: number): PackedFrame => {
    const fn = program.functions[fnId];
    if (fn === undefined) throw new RangeError(`Unknown function id ${String(fnId)}`);
    if (frames.length >= maxCallDepth) throw new RangeError('Maximum call stack size exceeded');
    const slots = new Array<number>(fn.slotCount).fill(0);
    const copied = Math.min(fnArgs.length, fn.slotCount);
    for (let i = 0; i < copied; i++) {
      slots[i] = fnArgs[i]!;
    }
    const frame: PackedFrame = { fn, slots, pc: 0, retDst };
    frames.push(frame);
    return frame;
  };

  let frame = enter(entryFnId, args, -1);
  let code = frame.fn.code;
  let consts = frame.fn.consts;
  let slots = frame.slots;
  let pc = 0;

  for (;;) {
    const word = code[pc]!;
    const op = word & 0xff;
    if (counters !== undefined) {
      counters[op] = (counters[op] ?? 0) + 1;
    }

    switch (op) {
      case Op.CONST: {
        slots[(word >>> 8) & 0xff] = consts[(word >>> 16) & 0xff] as number;
        pc += PACKED_STRIDE;
        break;
      }
      case Op.MOV: {
        slots[(word >>> 8) & 0xff] = slots[(word >>> 16) & 0xff]!;
        pc += PACKED_STRIDE;
        break;
      }
      case Op.ADD_I32: {
        slots[(word >>> 8) & 0xff] =
          (slots[(word >>> 16) & 0xff]! + slots[(word >>> 24) & 0xff]!) | 0;
        pc += PACKED_STRIDE;
        break;
      }
      case Op.SUB_I32: {
        slots[(word >>> 8) & 0xff] =
          (slots[(word >>> 16) & 0xff]! - slots[(word >>> 24) & 0xff]!) | 0;
        pc += PACKED_STRIDE;
        break;
      }
      case Op.MUL_I32: {
        slots[(word >>> 8) & 0xff] =
          (slots[(word >>> 16) & 0xff]! * slots[(word >>> 24) & 0xff]!) | 0;
        pc += PACKED_STRIDE;
        break;
      }
      case Op.IMUL32: {
        slots[(word >>> 8) & 0xff] = Math.imul(
          slots[(word >>> 16) & 0xff]!,
          slots[(word >>> 24) & 0xff]!,
        );
        pc += PACKED_STRIDE;
        break;
      }
      case Op.BIT_AND: {
        slots[(word >>> 8) & 0xff] =
          slots[(word >>> 16) & 0xff]! & slots[(word >>> 24) & 0xff]!;
        pc += PACKED_STRIDE;
        break;
      }
      case Op.BIT_OR: {
        slots[(word >>> 8) & 0xff] =
          slots[(word >>> 16) & 0xff]! | slots[(word >>> 24) & 0xff]!;
        pc += PACKED_STRIDE;
        break;
      }
      case Op.BIT_XOR: {
        slots[(word >>> 8) & 0xff] =
          slots[(word >>> 16) & 0xff]! ^ slots[(word >>> 24) & 0xff]!;
        pc += PACKED_STRIDE;
        break;
      }
      case Op.SHL: {
        slots[(word >>> 8) & 0xff] =
          slots[(word >>> 16) & 0xff]! << slots[(word >>> 24) & 0xff]!;
        pc += PACKED_STRIDE;
        break;
      }
      case Op.SHR: {
        slots[(word >>> 8) & 0xff] =
          slots[(word >>> 16) & 0xff]! >> slots[(word >>> 24) & 0xff]!;
        pc += PACKED_STRIDE;
        break;
      }
      case Op.USHR: {
        slots[(word >>> 8) & 0xff] =
          slots[(word >>> 16) & 0xff]! >>> slots[(word >>> 24) & 0xff]!;
        pc += PACKED_STRIDE;
        break;
      }
      case Op.LT: {
        slots[(word >>> 8) & 0xff] =
          slots[(word >>> 16) & 0xff]! < slots[(word >>> 24) & 0xff]! ? 1 : 0;
        pc += PACKED_STRIDE;
        break;
      }
      case Op.LTE: {
        slots[(word >>> 8) & 0xff] =
          slots[(word >>> 16) & 0xff]! <= slots[(word >>> 24) & 0xff]! ? 1 : 0;
        pc += PACKED_STRIDE;
        break;
      }
      case Op.GT: {
        slots[(word >>> 8) & 0xff] =
          slots[(word >>> 16) & 0xff]! > slots[(word >>> 24) & 0xff]! ? 1 : 0;
        pc += PACKED_STRIDE;
        break;
      }
      case Op.GTE: {
        slots[(word >>> 8) & 0xff] =
          slots[(word >>> 16) & 0xff]! >= slots[(word >>> 24) & 0xff]! ? 1 : 0;
        pc += PACKED_STRIDE;
        break;
      }
      case Op.SEQ: {
        slots[(word >>> 8) & 0xff] =
          slots[(word >>> 16) & 0xff]! === slots[(word >>> 24) & 0xff]! ? 1 : 0;
        pc += PACKED_STRIDE;
        break;
      }
      case Op.XOR_USHR: {
        const dst = (word >>> 8) & 0xff;
        const value = slots[dst]!;
        slots[dst] = value ^ (value >>> slots[(word >>> 16) & 0xff]!);
        pc += PACKED_STRIDE;
        break;
      }
      case Op.ROTL: {
        const dst = (word >>> 8) & 0xff;
        const value = slots[dst]!;
        const k = slots[(word >>> 16) & 0xff]! & 31;
        slots[dst] = (value << k) | (value >>> ((32 - k) & 31));
        pc += PACKED_STRIDE;
        break;
      }
      case Op.CALL: {
        const dst = (word >>> 8) & 0xff;
        const fnId = (word >>> 16) & 0xff;
        const argCount = (word >>> 24) & 0xff;
        const argStart = code[pc + 1]!;
        const callArgs: number[] = [];
        for (let i = 0; i < argCount; i++) {
          callArgs.push(slots[argStart + i]!);
        }
        frame.pc = pc + PACKED_STRIDE;
        frame = enter(fnId, callArgs, dst);
        code = frame.fn.code;
        consts = frame.fn.consts;
        slots = frame.slots;
        pc = 0;
        break;
      }
      case Op.LEN: {
        const obj = objects[slots[(word >>> 16) & 0xff]!] as { readonly length: number };
        slots[(word >>> 8) & 0xff] = obj.length;
        pc += PACKED_STRIDE;
        break;
      }
      case Op.LOAD_IDX: {
        const obj = objects[slots[(word >>> 16) & 0xff]!] as ArrayLike<number>;
        slots[(word >>> 8) & 0xff] = obj[slots[(word >>> 24) & 0xff]!] ?? 0;
        pc += PACKED_STRIDE;
        break;
      }
      case Op.JMP: {
        pc = code[pc + 1]!;
        break;
      }
      case Op.JMP_IF_FALSE: {
        pc = slots[(word >>> 8) & 0xff] ? pc + PACKED_STRIDE : code[pc + 1]!;
        break;
      }
      case Op.JLT: {
        pc =
          slots[(word >>> 8) & 0xff]! < slots[(word >>> 16) & 0xff]!
            ? pc + PACKED_STRIDE
            : code[pc + 1]!;
        break;
      }
      case Op.JGT: {
        pc =
          slots[(word >>> 8) & 0xff]! > slots[(word >>> 16) & 0xff]!
            ? pc + PACKED_STRIDE
            : code[pc + 1]!;
        break;
      }
      case Op.JSEQ: {
        pc =
          slots[(word >>> 8) & 0xff]! === slots[(word >>> 16) & 0xff]!
            ? pc + PACKED_STRIDE
            : code[pc + 1]!;
        break;
      }
      case Op.JBITNZ: {
        pc =
          (slots[(word >>> 8) & 0xff]! & slots[(word >>> 16) & 0xff]!) !== 0
            ? code[pc + 1]!
            : pc + PACKED_STRIDE;
        break;
      }
      case Op.ADD_JMP: {
        const dst = (word >>> 8) & 0xff;
        slots[dst] = (slots[dst]! + slots[(word >>> 16) & 0xff]!) | 0;
        pc = code[pc + 1]!;
        break;
      }
      case Op.RET: {
        const value = slots[(word >>> 8) & 0xff]!;
        frames.pop();
        const caller = frames[frames.length - 1];
        if (caller === undefined) return value;
        caller.slots[frame.retDst] = value;
        frame = caller;
        code = caller.fn.code;
        consts = caller.fn.consts;
        slots = caller.slots;
        pc = caller.pc;
        break;
      }
      default: {
        throw new RangeError(`Unsupported packed opcode ${String(op)}`);
      }
    }
  }
}
