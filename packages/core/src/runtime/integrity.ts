import type { TamperPolicy, VmChaosEdge, VmNodeCode, VmProgram } from './types.js';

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

const VERIFIED = new WeakSet<VmProgram>();

/**
 * Verifies the digest chain once per program object. `tamper` selects the
 * mismatch response: `passive` throws a controlled `RangeError`, `degrade`
 * ignores the mismatch and continues, and `trap` runs `debugger` first.
 *
 * A degraded mismatch is not cached, so a later `passive` call still rejects.
 */
export function verifyProgramIntegrity(
  program: VmProgram,
  tamper: TamperPolicy = 'passive',
): void {
  if (VERIFIED.has(program)) return;
  let failed = false;
  for (const fn of program.functions) {
    const nodes = fn.nodes;
    if (nodes === undefined || nodes.length === 0) continue;
    if (!nodes.some((node) => node.digest !== undefined)) continue;
    let hash =
      fn.chaos === undefined || fn.chaos.length === 0
        ? DIGEST_SEED
        : digestChaos(fn.chaos, DIGEST_SEED);
    for (const node of nodes) {
      hash = digestNode(node, hash);
      if (node.digest !== undefined && node.digest !== hash) {
        failed = true;
        break;
      }
    }
    if (failed) break;
  }
  if (failed) {
    if (tamper === 'degrade') return;
    if (tamper === 'trap') debugger;
    throw new RangeError('vmify: mesh node integrity check failed');
  }
  VERIFIED.add(program);
}
