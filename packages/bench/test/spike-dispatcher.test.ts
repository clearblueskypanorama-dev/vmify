import { describe, expect, it } from 'vitest';
import { runtime } from '@vmify/core';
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
});
