import type { DynamicSuperopSpec } from '../isa/dynamic-superops.js';
import { definitionOf, instructionSize, type OperandKind } from '../isa/spec.js';
import { createSeededPrng } from '../mutation/prng.js';

function isPermuted(kind: OperandKind): boolean {
  return kind === 'W' || kind === 'R' || kind === 'RW' || kind === 'N';
}

/**
 * Builds `π` as `π[logicalSlot] = physicalSlot`. Reserved range slots keep
 * their identity mapping; the rest are shuffled with the pass-local seed.
 */
export function makePermutation(
  slotCount: number,
  fixed: ReadonlySet<number>,
  seed: number,
): number[] {
  const free: number[] = [];
  for (let slot = 0; slot < slotCount; slot++) {
    if (!fixed.has(slot)) free.push(slot);
  }
  const prng = createSeededPrng(seed);
  const logical = [...free];
  for (let index = free.length - 1; index > 0; index--) {
    const swap = prng.nextInt(index + 1);
    const value = free[index]!;
    free[index] = free[swap]!;
    free[swap] = value;
  }
  const permutation = Array.from({ length: slotCount }, (_, slot) => slot);
  logical.forEach((slot, index) => {
    permutation[slot] = free[index]!;
  });
  return permutation;
}

/** Rewrites every slot operand in one node to its physical index. */
export function permuteCode(
  code: Uint16Array,
  permutation: readonly number[],
  superops?: readonly DynamicSuperopSpec[],
): Uint16Array {
  const out = new Uint16Array(code);
  let pc = 0;
  while (pc < out.length) {
    const op = out[pc]!;
    const definition = definitionOf(op);
    const operands =
      definition?.operands ?? superops?.find((spec) => spec.id === op)?.operands;
    if (operands !== undefined) {
      operands.forEach((kind, index) => {
        if (!isPermuted(kind)) return;
        const at = pc + 1 + index;
        const logical = out[at]!;
        out[at] = permutation[logical] ?? logical;
      });
    }
    pc += instructionSize(op, superops);
  }
  return out;
}

