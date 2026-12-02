import { describe, expect, it } from 'vitest';
import { isa, runtime } from '@vmify/core';
import { buildSpikeKernels, probeDepthGuard } from '../src/spike-dispatcher.js';

const DOCUMENTED_CHECKSUMS: Record<string, number> = {
  'k-int-hash': 0x4462370b,
  'k-array-scan': 0x2ed62cbc,
  'k-branch-fsm': 0xf1ef1ecc,
};

function decodedWordCount(code: Uint16Array): number {
  let pc = 0;
  while (pc < code.length) {
    pc += runtime.instructionSize(code[pc]!);
  }
  return pc;
}

describe('@vmify/bench G-1 dispatcher spike', () => {
  it('executes every hand-assembled kernel with the native checksum', () => {
    for (const kernel of buildSpikeKernels()) {
      const expected = kernel.native();
      const options = { objects: kernel.objects };
      expect(runtime.runVm(kernel.baseProgram, 0, kernel.args, options), kernel.name).toBe(expected);
      expect(runtime.runVm(kernel.fusedProgram, 0, kernel.args, options), kernel.name).toBe(
        expected,
      );
      expect(expected, kernel.name).toBe(DOCUMENTED_CHECKSUMS[kernel.name]);
    }
  });

  it('produces the same result on float64 and array slot files', () => {
    for (const kernel of buildSpikeKernels()) {
      const expected = kernel.native();
      const float64 = runtime.runVm(kernel.fusedProgram, 0, kernel.args, {
        objects: kernel.objects,
        slotKind: 'float64',
      });
      expect(float64, kernel.name).toBe(expected);
    }
  });

  it('rejects int32 slots as a full slot file: uint32 results truncate', () => {
    const fsm = buildSpikeKernels().find((kernel) => kernel.name === 'k-branch-fsm');
    expect(fsm).toBeDefined();
    const expected = fsm!.native();
    const int32 = runtime.runVm(fsm!.fusedProgram, 0, fsm!.args, {
      objects: fsm!.objects,
      slotKind: 'int32',
    });
    expect(int32).not.toBe(expected);
    expect((int32 >>> 0)).toBe(expected);
  });

  it('keeps fused superoperators semantically identical to plain lowering', () => {
    for (const kernel of buildSpikeKernels()) {
      const base = kernel.baseProgram.functions[0]!;
      const fused = kernel.fusedProgram.functions[0]!;
      expect(decodedWordCount(base.code), kernel.name).toBe(base.code.length);
      expect(decodedWordCount(fused.code), kernel.name).toBe(fused.code.length);
      expect(fused.code.length, kernel.name).toBeLessThan(base.code.length);
    }
  });

  it('encodes instruction streams that decode to an exact word boundary', () => {
    for (const kernel of buildSpikeKernels()) {
      for (const program of [kernel.baseProgram, kernel.fusedProgram]) {
        const fn = program.functions[0]!;
        expect(decodedWordCount(fn.code), kernel.name).toBe(fn.code.length);
        expect(fn.code.length, kernel.name).toBeGreaterThan(0);
      }
    }
  });

  it('guards the virtual call stack at maxCallDepth', () => {
    const guard = probeDepthGuard();
    expect(guard.okDepth).toBe(guard.maxCallDepth - 1);
    expect(guard.threwAt).toBe(guard.maxCallDepth);
  });

  it('rejects unresolved labels at assembly time', () => {
    const assembler = new runtime.Assembler(1);
    assembler.jump(assembler.label());
    expect(() => assembler.finish()).toThrow(/Unresolved label/);
  });

  it('passes structural validation for every assembled kernel', () => {
    for (const kernel of buildSpikeKernels()) {
      for (const program of [kernel.baseProgram, kernel.fusedProgram]) {
        expect(isa.validateProgram(program), kernel.name).toEqual([]);
      }
    }
  });

  it('flags each structural defect class', () => {
    const codes: Record<string, string> = {};

    const badSlot = (() => {
      const a = new runtime.Assembler(2, 1);
      a.ret(9);
      return { functions: [a.finish()] };
    })();
    codes.slot = isa.validateProgram(badSlot)[0]?.code ?? 'none';

    const badTarget = { functions: [{ code: Uint16Array.from([isa.Op.JMP, 1]), consts: [], slotCount: 1, paramCount: 0 }] };
    codes.target = isa.validateProgram(badTarget)[0]?.code ?? 'none';

    const fallsOff = {
      functions: [{ code: Uint16Array.from([isa.Op.MOV, 0, 0]), consts: [], slotCount: 1, paramCount: 0 }],
    };
    codes.fallThrough = isa.validateProgram(fallsOff)[0]?.code ?? 'none';

    const uninitialized = (() => {
      const a = new runtime.Assembler(2, 0);
      a.loadConst(0, 1);
      a.ret(1);
      return { functions: [a.finish()] };
    })();
    codes.unwritten = isa.validateProgram(uninitialized)[0]?.code ?? 'none';

    const unknown = {
      functions: [{ code: Uint16Array.from([200]), consts: [], slotCount: 1, paramCount: 0 }],
    };
    codes.unknown = isa.validateProgram(unknown)[0]?.code ?? 'none';

    const empty = { functions: [{ code: new Uint16Array(), consts: [], slotCount: 1, paramCount: 0 }] };
    codes.empty = isa.validateProgram(empty)[0]?.code ?? 'none';

    const badShape = { functions: [{ code: Uint16Array.from([isa.Op.RET, 0]), consts: [], slotCount: 1, paramCount: 9 }] };
    codes.shape = isa.validateProgram(badShape)[0]?.code ?? 'none';

    expect(codes).toEqual({
      slot: 'slot_out_of_range',
      target: 'bad_branch_target',
      fallThrough: 'fall_through_end',
      unwritten: 'slot_read_before_write',
      unknown: 'unknown_opcode',
      empty: 'empty_code',
      shape: 'bad_function_shape',
    });
  });

  it('treats in-place superoperators as read-modify-write', () => {
    const a = new runtime.Assembler(2, 0);
    a.rotl(0, 1);
    a.ret(0);
    const messages = isa
      .validateProgram({ functions: [a.finish()] })
      .filter((issue) => issue.code === 'slot_read_before_write')
      .map((issue) => issue.message);
    expect(messages.some((message) => message.includes('slot 0'))).toBe(true);
  });

  it('accepts an unconditional back edge as the final instruction', () => {
    const a = new runtime.Assembler(2, 1);
    a.loadConst(0, 1);
    const loop = a.label();
    a.place(loop);
    a.addJmp(0, 0, loop);
    expect(isa.validateProgram({ functions: [a.finish()] })).toEqual([]);
  });

  it('leaves missing parameters undefined instead of zero', () => {
    const a = new runtime.Assembler(2, 2);
    a.ret(1);
    const program = { functions: [a.finish()] };
    expect(runtime.runVm(program, 0, [42])).toBeUndefined();
    expect(runtime.runVm(program, 0, [42, 7])).toBe(7);
  });

  it('preserves -0 and NaN through the constant pool and slots', () => {
    const negativeZero = new runtime.Assembler(1, 0);
    negativeZero.loadConst(0, -0);
    negativeZero.ret(0);
    expect(Object.is(runtime.runVm({ functions: [negativeZero.finish()] }, 0), -0)).toBe(true);

    const notANumber = new runtime.Assembler(1, 0);
    notANumber.loadConst(0, Number.NaN);
    notANumber.ret(0);
    expect(Number.isNaN(runtime.runVm({ functions: [notANumber.finish()] }, 0))).toBe(true);
  });

  it('returns JS booleans from comparison opcodes', () => {
    for (const op of ['LT', 'LTE', 'GT', 'GTE', 'SEQ'] as const) {
      const a = new runtime.Assembler(3, 0);
      a.loadConst(0, 1);
      a.loadConst(1, 1);
      a.bin(op, 2, 0, 1);
      a.ret(2);
      const result = runtime.runVm({ functions: [a.finish()] }, 0);
      expect(typeof result, op).toBe('boolean');
    }
  });

  it('does not let extra arguments overwrite local slots', () => {
    const a = new runtime.Assembler(4, 1);
    a.ret(1);
    expect(runtime.runVm({ functions: [a.finish()] }, 0, [10, 20, 30])).toBeUndefined();
  });

  it('rejects operands that do not fit the 16-bit word encoding', () => {
    const a = new runtime.Assembler(1, 0);
    expect(() => a.ret(70_000)).toThrow(/16-bit word/);
    expect(() => a.ret(1.5)).toThrow(/16-bit word/);
  });

  it('rejects placing the same label twice', () => {
    const a = new runtime.Assembler(1, 0);
    const label = a.label();
    a.place(label);
    expect(() => a.place(label)).toThrow(/placed twice/);
  });

  it('returns undefined for out-of-bounds indexed loads', () => {    const a = new runtime.Assembler(3, 0);
    a.loadConst(0, 0);
    a.loadConst(1, 5);
    a.loadIdx(2, 0, 1);
    a.ret(2);
    const objects = [new Int32Array([1, 2, 3])];
    expect(runtime.runVm({ functions: [a.finish()] }, 0, [], { objects })).toBeUndefined();
  });
});
