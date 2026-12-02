import { instructionSize } from '../isa/spec.js';
import type { VmProgram } from './types.js';

/** Collects every opcode id actually referenced in a compiled `VmProgram`. */
export function collectUsedOpcodes(program: VmProgram): Set<number> {
  const used = new Set<number>();
  for (const fn of program.functions) {
    const codes =
      fn.nodes !== undefined && fn.nodes.length > 0
        ? fn.nodes.map((node) => node.code)
        : [fn.code];
    for (const code of codes) {
      let pc = 0;
      while (pc < code.length) {
        const op = code[pc]!;
        used.add(op);
        pc += instructionSize(op);
      }
    }
  }
  return used;
}
