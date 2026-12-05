import { describe, expect, it } from 'vitest';
import { MESH_PROFILES, resolveMeshProfile } from '../src/mesh/profile.js';
import { obfuscate } from '../src/index.js';

const SOURCE = `
  function run(n) {
    let keep = 12345;
    let acc = 0;
    let i = 0;
    while (i < n) {
      acc = (acc + 3) | 0;
      i = (i + 1) | 0;
    }
    return acc + keep;
  }
  globalThis.__rf_out = run(10);
`;

function runHardened(source: string, seed = 3): unknown {
  const code = obfuscate(source, { preset: 'hardened', mode: 'full', seed }).code;
  new Function(code)();
  return (globalThis as Record<string, unknown>).__rf_out;
}

describe('reversible fiber decoys (V2-8e)', () => {
  it('gates the profile and validates dependencies', () => {
    expect(MESH_PROFILES.fast.reversibleFiberDecoys).toBe(false);
    expect(MESH_PROFILES.balanced.reversibleFiberDecoys).toBe(false);
    expect(MESH_PROFILES.hardened.reversibleFiberDecoys).toBe(true);
    expect(() =>
      resolveMeshProfile('balanced', {
        fiberInterleaving: true,
        decoyRatio: 0.1,
        reversibleFiberDecoys: true,
      }),
    ).not.toThrow();
    expect(() =>
      resolveMeshProfile('hardened', { fiberInterleaving: false, reversibleFiberDecoys: true }),
    ).toThrow(/reversibleFiberDecoys/);
  });

  it('runs a hot loop with a live quiescent slot', () => {
    expect(runHardened(SOURCE)).toBe(12375);
  });

  it('preserves -0, NaN, BigInt and objects across node boundaries', () => {
    const source = `
      function f(mode) {
        let keep = mode === 0 ? -0 : mode === 1 ? NaN : mode === 2 ? 10n : { x: 7 };
        let acc = 0;
        let i = 0;
        while (i < 6) { acc = (acc + 1) | 0; i = (i + 1) | 0; }
        if (mode === 0) return Object.is(keep, -0) ? acc : -1;
        if (mode === 1) return Number.isNaN(keep) ? acc : -1;
        if (mode === 2) return keep === 10n ? acc : -1;
        return keep.x === 7 ? acc : -1;
      }
      globalThis.__rf_out = [f(0), f(1), f(2), f(3)];
    `;
    expect(runHardened(source)).toEqual([6, 6, 6, 6]);
  });

  it('preserves try/finally, recursion and async suspension', async () => {
    const source = `
      function walk(n) {
        let keep = 99;
        try {
          if (n <= 0) return keep;
          return walk(n - 1) + 1;
        } finally {
          keep = keep + 1;
        }
      }
      async function wait(n) {
        let keep = 5;
        for (let i = 0; i < n; i++) await Promise.resolve(i);
        return keep + n;
      }
      globalThis.__rf_out = walk(8);
      globalThis.__rf_async = wait(3);
    `;
    const code = obfuscate(source, { preset: 'hardened', mode: 'full', seed: 5 }).code;
    new Function(code)();
    expect((globalThis as Record<string, unknown>).__rf_out).toBe(107);
    await expect(
      (globalThis as Record<string, unknown>).__rf_async as Promise<number>,
    ).resolves.toBe(8);
  });

  it('keeps fast and balanced output free of the decoy helpers', () => {
    for (const preset of ['fast', 'balanced'] as const) {
      const code = obfuscate(SOURCE, { preset, mode: 'full', seed: 3 }).code;
      expect(code).not.toMatch(/\.ms\b/);
      expect(code).not.toMatch(/\.mm\b/);
    }
    const hardened = obfuscate(SOURCE, { preset: 'hardened', mode: 'full', seed: 3 }).code;
    expect(hardened).toMatch(/\.ms\b/);
    expect(hardened).toMatch(/\.mm\b/);
    expect(hardened).toMatch(/sl\.length < 16/);
    const literal = obfuscate(SOURCE, {
      preset: 'hardened',
      mode: 'full',
      packaging: 'literal',
      seed: 3,
    }).code;
    expect(literal).toMatch(/q: \[/);
  });
});
