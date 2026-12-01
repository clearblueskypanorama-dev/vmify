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
      const vmResult = runtime.runVm(kernel.program, 0, kernel.args);
      expect(vmResult, kernel.name).toBe(kernel.native());
      expect(vmResult, kernel.name).toBe(DOCUMENTED_CHECKSUMS[kernel.name]);
    }
  });

  it('encodes instruction streams that decode to an exact word boundary', () => {
    for (const kernel of buildSpikeKernels()) {
      const fn = kernel.program.functions[0]!;
      expect(decodedWordCount(fn.code), kernel.name).toBe(fn.code.length);
      expect(fn.code.length, kernel.name).toBeGreaterThan(0);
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
