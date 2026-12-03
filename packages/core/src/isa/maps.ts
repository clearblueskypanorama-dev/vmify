import { createSeededPrng } from '../mutation/prng.js';
import { deriveSubSeed } from '../mutation/seed.js';

/**
 * Per-engine physical opcode tables (`docs/IR.md` §4.16, `D27`).
 *
 * `enc[logical] = physical` is a strict permutation of the 16-bit opcode
 * space; `dec` is its inverse. Physical ids 128..135 stay reserved for the
 * M3.3 dynamic superoperators, so the tables cover the whole 0..255 range now
 * and never need a second layout pass.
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
  const prng = createSeededPrng(deriveSubSeed(seed, `isa:${String(engine)}`));
  for (let index = ISA_TABLE_SIZE - 1; index > 0; index--) {
    const swap = prng.nextInt(index + 1);
    const value = enc[index]!;
    enc[index] = enc[swap]!;
    enc[swap] = value;
  }
  const dec = new Array<number>(ISA_TABLE_SIZE);
  for (let logical = 0; logical < ISA_TABLE_SIZE; logical++) {
    dec[enc[logical]!] = logical;
  }
  return { enc, dec };
}
