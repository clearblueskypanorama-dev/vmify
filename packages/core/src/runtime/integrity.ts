import type { VmChaosEdge, VmNodeCode } from './types.js';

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

/**
 * Mixes the chaos edge table into the chain seed. The compiler calls this
 * before node 0, so a single `prog` byte change fails on first activation.
 */
export function digestChaos(
  chaos: readonly VmChaosEdge[],
  seed: number = DIGEST_SEED,
): number {
  let hash = seed >>> 0;
  hash = digestMix(hash, chaos.length);
  for (const edge of chaos) {
    hash = digestMix(hash, edge.hops.length);
    for (const hop of edge.hops) {
      hash = digestMix(hash, hop.engine);
      hash = digestMix(hash, hop.ticket);
      if (hop.key !== undefined) hash = digestMix(hash, hop.key);
      hash = digestMix(hash, hop.prog.length);
      for (const byte of hop.prog) hash = digestMix(hash, byte);
    }
  }
  return hash >>> 0;
}

export function computeDigestChain(
  nodes: readonly VmNodeCode[],
  chaos?: readonly VmChaosEdge[],
): number[] {
  const digests: number[] = [];
  let hash = chaos === undefined || chaos.length === 0 ? DIGEST_SEED : digestChaos(chaos);
  for (const node of nodes) {
    hash = digestNode(node, hash);
    digests.push(hash);
  }
  return digests;
}

/**
 * `K[0..N]` node-unseal chain (`V2-8c` c-3): `K[0]` is the chaos seed and
 * `K[k+1]` folds node `k`'s ciphertext. The array never includes `H_ch`.
 */
export function computeNodeKeys(
  nodes: readonly VmNodeCode[],
  chaos?: readonly VmChaosEdge[],
): number[] {
  const keys: number[] = [
    chaos === undefined || chaos.length === 0 ? DIGEST_SEED : digestChaos(chaos),
  ];
  for (const node of nodes) keys.push(digestNode(node, keys[keys.length - 1]!));
  return keys;
}
