export interface SeededPrng {
  nextU32(): number;
  nextFloat(): number;
  nextInt(maxExclusive: number): number;
}

/** Deterministic mulberry32 PRNG for polymorphic/metamorphic passes. */
export function createSeededPrng(seed: number): SeededPrng {
  let state = seed >>> 0;
  const nextU32 = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  return {
    nextU32,
    nextFloat: () => nextU32() / 0x1_0000_0000,
    nextInt: (maxExclusive: number) => {
      if (maxExclusive <= 0) return 0;
      return nextU32() % maxExclusive;
    },
  };
}
