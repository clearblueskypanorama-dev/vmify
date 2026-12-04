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
 * v1 `packed` byte baselines. The `V2-3b-2` cutover moved `fast` literal output
 * onto the v2 register pipeline, so literal bytes are no longer pinned; packed
 * output stays on the v1 payload codec and keeps its exact baselines until
 * `V2-5`. Both pairs are tied to the pinned esbuild (lockfile) because the
 * minified text comes from `minifyCode`.
 */
const FAST_GOLDEN: Readonly<Record<string, { packed: string; packedMin: string }>> = {
  empty: {
    packed: '82b941eb8323c46b366b31352930256766659ed3b20b30341473ac9b4096513a',
    packedMin: 'c7965d90a7f09fc76a6e2dcbdbeb6ed8d2d22dce704d088a4bb23dad27feed5b',
  },
  small: {
    packed: '4148b926c530966892e8886df70da272bb7b1548b22778726aa7c84d60b1de8f',
    packedMin: 'df07a5bb2c624937384cec46bc88be4106a5a66bf02ef4f8c451dfc61adb04f2',
  },
  medium: {
    packed: '6ed3a17d3630e70d2c28cd597fdd819a10b7424cfe6a7561ad8e18b3aee9c827',
    packedMin: '8398c3cf53cd6c97dcf4766fde02417521fe085f534c010305e54d6475540da9',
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

  it('keeps v2 fast output deterministic and the v1 packed baselines byte-identical', () => {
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
      expect(packed.metadata.pipelineVersion).toBe('legacy');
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

    expect(run('fast', 1, 'packed')).toContain('_u(');
    expect(run('balanced', 1, 'literal')).not.toContain('_u(');
  });
});
