import { createSeededPrng } from '../mutation/prng.js';
import { deriveSubSeed } from '../mutation/seed.js';
import { DYNAMIC_SUPEROP_BASE, MAX_DYNAMIC_SUPEROPS } from './dynamic-superops.js';

/**
 * Per-engine physical opcode tables (`docs/IR.md` §4.16, `D27`).
 *
 * `enc[logical] = physical` is a strict permutation of the 16-bit opcode
 * space; `dec` is its inverse. Physical ids 128..135 are fixed points reserved
 * for the M3.3 dynamic superoperators; the remaining 248 ids are permuted.
 */
export interface EngineMaps {
  readonly enc: readonly number[];
  readonly dec: readonly number[];
}

export const ISA_ENGINE_IDS = [0, 1, 2, 3] as const;
export const ISA_TABLE_SIZE = 256;

export function buildEngineMaps(seed: number): readonly EngineMaps[] {
  return ISA_ENGINE_IDS.map((engine) => buildEngineMap(seed, engine));
}

function buildEngineMap(seed: number, engine: number): EngineMaps {
  const enc = Array.from({ length: ISA_TABLE_SIZE }, (_, index) => index);
  const reservedEnd = DYNAMIC_SUPEROP_BASE + MAX_DYNAMIC_SUPEROPS;
  const free: number[] = [];
  for (let index = 0; index < ISA_TABLE_SIZE; index++) {
    if (index < DYNAMIC_SUPEROP_BASE || index >= reservedEnd) free.push(index);
  }
  const prng = createSeededPrng(deriveSubSeed(seed, `isa:${String(engine)}`));
  for (let index = free.length - 1; index > 0; index--) {
    const swap = prng.nextInt(index + 1);
    const value = free[index]!;
    free[index] = free[swap]!;
    free[swap] = value;
  }
  const logical = Array.from({ length: ISA_TABLE_SIZE }, (_, index) => index).filter(
    (index) => index < DYNAMIC_SUPEROP_BASE || index >= reservedEnd,
  );
  logical.forEach((slot, index) => {
    enc[slot] = free[index]!;
  });
  const dec = new Array<number>(ISA_TABLE_SIZE);
  for (let id = 0; id < ISA_TABLE_SIZE; id++) {
    dec[enc[id]!] = id;
  }
  return { enc, dec };
}
