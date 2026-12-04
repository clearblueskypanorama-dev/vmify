import { createSeededPrng } from '../mutation/prng.js';
import { deriveSubSeed } from '../mutation/seed.js';

/**
 * Per-engine physical opcode tables (`docs/IR.md` §4.16, `D27`).
 *
 * `enc[logical] = physical` is a strict permutation over all 256 opcode ids
 * (including ephemeral M3.3 dynamic superop ids `128..135`); `dec` is its
 * exact inverse.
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
  for (let index = enc.length - 1; index > 0; index--) {
    const swap = prng.nextInt(index + 1);
    const value = enc[index]!;
    enc[index] = enc[swap]!;
    enc[swap] = value;
  }
  const dec = new Array<number>(ISA_TABLE_SIZE);
  for (let id = 0; id < ISA_TABLE_SIZE; id++) {
    dec[enc[id]!] = id;
  }
  return { enc, dec };
}
