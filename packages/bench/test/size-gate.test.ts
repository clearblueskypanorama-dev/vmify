import { createHash } from 'node:crypto';
import { obfuscate, type ObfuscatePreset } from '@vmify/core';
import { describe, expect, it } from 'vitest';
import { measureCodeSize, minifyCode } from '../src/size.js';

const EMPTY = '';

const SMALL = `
function main(n) {
  let s = 0;
  for (let i = 0; i < n; i++) s = (s * 31 + i) | 0;
  return s;
}
globalThis.__vmify_size_gate = main(1000);
`;

const MEDIUM = `
function clamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }
function fold(arr) { let s = 0; for (let i = 0; i < arr.length; i++) s = (s + arr[i]) | 0; return s; }
function classify(n) {
  switch (n % 3) {
    case 0: return "a";
    case 1: return "b";
    default: return "c";
  }
}
function run(n) {
  const arr = [];
  for (let i = 0; i < n; i++) arr.push(clamp(i * 7, 0, 50));
  return fold(arr) + classify(n).length;
}
globalThis.__vmify_size_gate = run(64);
`;

const FIXTURES: readonly { name: string; code: string }[] = [
  { name: 'empty', code: EMPTY },
  { name: 'small', code: SMALL },
  { name: 'medium', code: MEDIUM },
];

/** Many small branches across node boundaries: the chaos byte budget worst case. */
const WORST_CASE = `
function pick(n) {
  let s = 0;
  for (let i = 0; i < n; i++) {
    if (i % 5 === 0) s = (s + i * 3) | 0;
    else if (i % 5 === 1) s = (s - i) | 0;
    else s ^= i;
  }
  return s;
}
function route(k) {
  switch (k % 4) {
    case 0: return pick(k);
    case 1: return k + 1;
    case 2: return pick(k - 1) - k;
    default: return -k;
  }
}
globalThis.__vmify_size_gate = route(64) + pick(16);
`;

const SIZE_FIXTURES: readonly { name: string; code: string }[] = [
  ...FIXTURES,
  { name: 'worst', code: WORST_CASE },
];

/**
 * v2 `packed` byte baselines (`V2-6a`). Both `fast` literal and packed run the
 * v2 register pipeline; literal bytes are not pinned, while packed output keeps
 * a deterministic SHA-256 pair tied to the pinned esbuild (lockfile) because the
 * minified text comes from `minifyCode`.
 */
const FAST_GOLDEN: Readonly<Record<string, { packed: string; packedMin: string }>> = {
  empty: {
    packed: '23c772db6c0f016be6b91cb0ab5800972008751f9c6bf6ec1041f8fb4df462dc',
    packedMin: '4b50dd7758ac907b2d45a005de3245695f832fb26e8d830ae29410dfcadf252d',
  },
  small: {
    packed: '5eb9febca07a85f402812d3cb452fc2e53dcf7e284cd6f40b2bcd87a873675a7',
    packedMin: '139200531174c879eaedfd4a4dd4bf8206faae21ead5178de0ad60f3ca69323a',
  },
  medium: {
    packed: 'f99f76322dc024fd8f6f5abf16657bab187ab046c7fda27de8a70b0af9cfc301',
    packedMin: 'bfef0f686538e33f50ed96f1e6af1675f327020acfbbbb693e9732042c2362dc',
  },
};

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

const PRESETS: readonly ObfuscatePreset[] = ['fast', 'balanced', 'hardened'];

/** BENCH_GATES.md §3.2 upper bounds, in min+gzip bytes. */
const CAPS: Record<ObfuscatePreset, number> = {
  fast: 5 * 1024,
  balanced: 10 * 1024,
  hardened: 20 * 1024,
};

function compile(code: string, preset: ObfuscatePreset) {
  return obfuscate(code, { preset, mode: 'full', sourceType: 'module', seed: 1 });
}

describe('G-2 size gate: fixed fixtures', () => {
  for (const preset of PRESETS) {
    it(`${preset}: stays within the min+gzip budget for all fixtures`, () => {
      const runtimeOnly = measureCodeSize(compile(EMPTY, preset).code);
      for (const fixture of SIZE_FIXTURES) {
        const result = compile(fixture.code, preset);
        const size = measureCodeSize(result.code);
        expect(size.rawBytes).toBeGreaterThan(0);
        expect(size.minGzipBytes).toBeLessThanOrEqual(CAPS[preset]);
        expect(result.metadata.packaging).toBe(preset === 'fast' ? 'literal' : 'packed');
        if (process.env.VMIFY_SIZE_REPORT === '1') {
          const delta = size.minGzipBytes - runtimeOnly.minGzipBytes;
          console.log(
            `${preset.padEnd(8)} ${fixture.name.padEnd(6)} raw=${String(size.rawBytes).padStart(6)} min=${String(size.minifiedBytes).padStart(6)} gzip=${String(size.minGzipBytes).padStart(5)} payload=${String(delta).padStart(5)}`,
          );
        }
      }
    });
  }

  it('keeps v2 fast output deterministic and the packed baselines byte-identical', () => {
    for (const fixture of FIXTURES) {
      const compiled = () =>
        obfuscate(fixture.code, {
          preset: 'fast',
          mode: 'full',
          sourceType: 'module',
          seed: 1,
        });
      const first = compiled();
      const second = compiled();
      expect(second.code).toBe(first.code);
      expect(second.metadata.pipelineVersion).toBe('v2');
      expect(sha256(minifyCode(second.code))).toBe(sha256(minifyCode(first.code)));

      const golden = FAST_GOLDEN[fixture.name]!;
      const packed = obfuscate(fixture.code, {
        preset: 'fast',
        mode: 'full',
        sourceType: 'module',
        seed: 1,
        packaging: 'packed',
      });
      expect(packed.metadata.pipelineVersion).toBe('v2');
      expect(sha256(packed.code), `${fixture.name} packed`).toBe(golden.packed);
      expect(sha256(minifyCode(packed.code)), `${fixture.name} packed min`).toBe(
        golden.packedMin,
      );
    }
  });

  it('keeps seed determinism and lets packaging override the preset default', () => {
    const run = (preset: ObfuscatePreset, seed: number, packaging?: 'literal' | 'packed') =>
      obfuscate(SMALL, { preset, mode: 'full', seed, ...(packaging ? { packaging } : {}) }).code;

    const balancedA = run('balanced', 11);
    const balancedB = run('balanced', 11);
    const balancedC = run('balanced', 12);
    expect(balancedA).toBe(balancedB);
    expect(balancedC).not.toBe(balancedA);

    const fastA = run('fast', 11);
    const fastB = run('fast', 12);
    expect(fastA).toBe(fastB);

    const fastPacked = obfuscate(SMALL, {
      preset: 'fast',
      mode: 'full',
      seed: 1,
      packaging: 'packed',
    });
    expect(fastPacked.metadata.packaging).toBe('packed');
    expect(fastPacked.code).not.toBe(run('fast', 1, 'literal'));
    expect(
      obfuscate(SMALL, { preset: 'balanced', mode: 'full', seed: 1, packaging: 'literal' })
        .metadata.packaging,
    ).toBe('literal');
  });
});
