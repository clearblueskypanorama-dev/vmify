import type { DynamicSuperopSpec } from '../isa/dynamic-superops.js';
import { instructionSize } from '../isa/spec.js';
import { plainNodeCodes } from './pool.js';
import type { VmProgram } from './types.js';

/** Opcode ids referenced by one code buffer. */
export function usedOpcodesOfCode(
  code: Uint16Array,
  used: Set<number> = new Set(),
  superops?: readonly DynamicSuperopSpec[],
): Set<number> {
  let pc = 0;
  while (pc < code.length) {
    const op = code[pc]!;
    used.add(op);
    pc += instructionSize(op, superops);
  }
  return used;
}

/** Collects every opcode id actually referenced in a compiled `VmProgram`. */
export function collectUsedOpcodes(program: VmProgram): Set<number> {
  const used = new Set<number>();
  const superops = program.superops;
  program.functions.forEach((fn, fnId) => {
    if (fn.nodes !== undefined && fn.nodes.length > 0) {
      for (const code of plainNodeCodes(fn, fnId)) usedOpcodesOfCode(code, used, superops);
    } else {
      usedOpcodesOfCode(fn.code, used, superops);
    }
  });
  return used;
}
