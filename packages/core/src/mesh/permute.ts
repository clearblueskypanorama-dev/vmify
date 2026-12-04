import type { DynamicSuperopSpec } from '../isa/dynamic-superops.js';
import { Op, definitionOf, instructionSize, type OperandKind } from '../isa/spec.js';
import { createSeededPrng } from '../mutation/prng.js';

/**
 * Slot bases that address a contiguous run (`slots[base + i]`). A permutation
 * cannot preserve contiguity, so these slots stay identity-mapped. Everything
 * else is free to move.
 */
const RANGE_WINDOWS: Readonly<Record<number, { start: number; count: number }>> = {
  [Op.CALL_DIRECT]: { start: 3, count: 2 },
  [Op.ARR_NEW]: { start: 2, count: 1 },
  [Op.CALL]: { start: 3, count: 2 },
  [Op.CALL_METHOD]: { start: 4, count: 3 },
  [Op.MAKE_CLOSURE]: { start: 3, count: 2 },
  [Op.NEW]: { start: 3, count: 2 },
  [Op.CALL_SUPER]: { start: 3, count: 2 },
  [Op.SUPER_CALL]: { start: 2, count: 1 },
};

function isPermuted(kind: OperandKind): boolean {
  return kind === 'W' || kind === 'R' || kind === 'RW' || kind === 'N';
}

/** Slots reserved by a contiguous operand window, plus their bases. */
export function collectFixedSlots(
  codes: readonly Uint16Array[],
  slotCount: number,
  superops?: readonly DynamicSuperopSpec[],
): Set<number> {
  const fixed = new Set<number>();
  for (const code of codes) {
    let pc = 0;
    while (pc < code.length) {
      const op = code[pc]!;
      const window = RANGE_WINDOWS[op];
      if (window !== undefined) {
        const count = code[pc + 1 + window.count]!;
        const base = code[pc + 1 + window.start]!;
        fixed.add(base);
        for (let index = 1; index < count; index++) {
          if (base + index < slotCount) fixed.add(base + index);
        }
      }
      pc += instructionSize(op, superops);
    }
  }
  return fixed;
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

