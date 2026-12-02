/** Turns the public `seed` option into the 32-bit value all passes use. */
export function normalizeSeed(seed: number | string | undefined): number {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return seed >>> 0;
  }
  if (typeof seed === 'string') {
    let h = 0x811c9dc5;
    for (let i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  }
  return 0x5f3759df;
}

/**
 * Derives a pass-local seed so adding a pass cannot shift another pass's PRNG
 * stream. `seed` must already be normalized.
 */
export function deriveSubSeed(seed: number, passName: string): number {
  let h = seed >>> 0;
  for (let i = 0; i < passName.length; i++) {
    h ^= passName.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // Final avalanche: short pass names still land far apart.
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}
