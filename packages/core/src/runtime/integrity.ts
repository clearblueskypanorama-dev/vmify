import type { VmNodeCode, VmProgram } from './types.js';

/**
 * Static digest chain over physical mesh nodes (`INV-C1`).
 *
 * The seed is a fixed constant; user seeds still change the digest because the
 * slot permutation and engine assignment feed the hash. This is an integrity
 * fingerprint, not a secret. The runtime re-computes the same chain on first
 * activation of a function.
 */
export const DIGEST_SEED = 0x811c9dc5;

export function digestMix(hash: number, value: number): number {
  return Math.imul((hash ^ (value >>> 0)) >>> 0, 0x01000193) >>> 0;
}

export function digestNode(node: VmNodeCode, previous: number): number {
  let hash = previous >>> 0;
  hash = digestMix(hash, node.engine ?? 0);
  hash = digestMix(hash, node.code.length);
  for (const word of node.code) hash = digestMix(hash, word);
  const permutation = node.permutation;
  hash = digestMix(hash, permutation?.length ?? 0);
  if (permutation !== undefined) {
    for (const slot of permutation) hash = digestMix(hash, slot);
  }
  return hash >>> 0;
}

export function computeDigestChain(nodes: readonly VmNodeCode[]): number[] {
  const digests: number[] = [];
  let hash = DIGEST_SEED;
  for (const node of nodes) {
    hash = digestNode(node, hash);
    digests.push(hash);
  }
  return digests;
}

const VERIFIED = new WeakSet<VmProgram>();

/** Verifies the digest chain once per program object. */
export function verifyProgramIntegrity(program: VmProgram): void {
  if (VERIFIED.has(program)) return;
  for (const fn of program.functions) {
    const nodes = fn.nodes;
    if (nodes === undefined || nodes.length === 0) continue;
    if (!nodes.some((node) => node.digest !== undefined)) continue;
    let hash = DIGEST_SEED;
    for (const node of nodes) {
      hash = digestNode(node, hash);
      if (node.digest !== undefined && node.digest !== hash) {
        throw new RangeError('vmify: mesh node integrity check failed');
      }
    }
  }
  VERIFIED.add(program);
}
