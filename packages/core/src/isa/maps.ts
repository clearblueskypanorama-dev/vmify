import { createSeededPrng } from '../mutation/prng.js';
import { deriveSubSeed } from '../mutation/seed.js';
import { definitionOf, mergeSignatureOf } from './spec.js';

/**
 * Per-engine physical opcode tables (`docs/IR.md` §4.16, `D27`).
 *
 * `enc[logical] = physical` is a strict permutation over all 256 opcode ids
 * (including ephemeral dynamic superop ids `128..143`); `dec` is its exact
 * inverse.
 *
 * `operandPerm[logical][i]` is the physical word slot (`0..arity-1`, relative
 * to the first operand) that holds logical operand `i`. It is engine
 * independent: every engine entry shares one table reference, so the handler
 * bodies stay single-copy (`V2-8b-1`). An empty entry means identity.
 */
export interface EngineMaps {
  readonly enc: readonly number[];
  readonly dec: readonly number[];
  readonly operandPerm: readonly (readonly number[])[];
}

export const ISA_ENGINE_IDS = [0, 1, 2, 3] as const;
export const ISA_TABLE_SIZE = 256;

export interface BuildEngineMapsOptions {
  /** Permute operand word order per opcode or merge signature (`V2-8b-1`). */
  readonly operandPermutation?: boolean;
  /** Key operand permutation by merge signature instead of opcode (`V2-5a`). */
  readonly mergedHandlers?: boolean;
  /** Engine pool size (`V2-8b-3b`); defaults to the four archetype ids. */
  readonly engineCount?: number;
}

const IDENTITY_OPERANDS: readonly number[] = [];

const IDENTITY_OPERAND_PERM: readonly (readonly number[])[] = Array.from(
  { length: ISA_TABLE_SIZE },
  () => IDENTITY_OPERANDS,
);

export function buildEngineMaps(
  seed: number,
  options: BuildEngineMapsOptions = {},
): readonly EngineMaps[] {
  const operandPerm =
    options.operandPermutation === true
      ? buildOperandPermutation(seed, options.mergedHandlers === true)
      : IDENTITY_OPERAND_PERM;
  const engineCount = Math.max(
    1,
    Math.floor(options.engineCount ?? ISA_ENGINE_IDS.length),
  );
  return Array.from(
    { length: engineCount },
    (_, engine) => ({ ...buildEngineMap(seed, engine), operandPerm }),
  );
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
  return { enc, dec, operandPerm: IDENTITY_OPERAND_PERM };
}

/**
 * Deranges the operands of every multi-operand opcode. Mergeable opcodes share
 * one permutation per signature so a merged handler can decode a single layout;
 * everything else is keyed by logical opcode. Superop ids (`>= 128`) have no
 * `OPS` entry and stay identity.
 */
function buildOperandPermutation(
  seed: number,
  mergedHandlers: boolean,
): readonly (readonly number[])[] {
  const table: (readonly number[])[] = Array.from(
    { length: ISA_TABLE_SIZE },
    () => IDENTITY_OPERANDS,
  );
  const byKey = new Map<string, readonly number[]>();
  for (let op = 0; op < ISA_TABLE_SIZE; op++) {
    const definition = definitionOf(op);
    if (definition === undefined || definition.operands.length < 2) continue;
    const signature = mergedHandlers ? mergeSignatureOf(op) : undefined;
    const key = signature === undefined ? `op:${String(op)}` : `sig:${signature}`;
    let perm = byKey.get(key);
    if (perm === undefined) {
      perm = deriveDerangement(seed, key, definition.operands.length);
      byKey.set(key, perm);
    }
    table[op] = perm;
  }
  return table;
}

/** Fixed-point-free permutation of `0..arity-1`, deterministic per key. */
function deriveDerangement(seed: number, key: string, arity: number): readonly number[] {
  const prng = createSeededPrng(deriveSubSeed(seed, `operand:${key}`));
  const perm = Array.from({ length: arity }, (_, index) => index);
  for (let attempt = 0; attempt < 16; attempt++) {
    for (let index = arity - 1; index > 0; index--) {
      const swap = prng.nextInt(index + 1);
      const value = perm[index]!;
      perm[index] = perm[swap]!;
      perm[swap] = value;
    }
    if (perm.every((slot, index) => slot !== index)) return [...perm];
  }
  // Cyclic shift is always a derangement for `arity >= 2`.
  return Array.from({ length: arity }, (_, index) => (index + 1) % arity);
}
