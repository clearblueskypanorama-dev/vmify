import { describe, expect, it } from 'vitest';
import { HELPER_IMUL32 } from '../src/codec/runtime-helpers.js';
import { obfuscate, prepareIR, synthesizeFromIR } from '../src/index.js';
import { createRuntimeBuildSession, printStatements } from '../src/js-ast/index.js';

function buildImul(): (a: unknown, b: unknown) => number {
  const session = createRuntimeBuildSession({ seed: 1, zeroIntrinsicCore: true });
  const fn = session.context.useHelper(HELPER_IMUL32);
  const source = printStatements(session.topStatements(), session.arena);
  return new Function(`${source}; return ${session.arena.nameOf(fn)};`)() as (
    a: unknown,
    b: unknown,
  ) => number;
}

function runFull(code: string): unknown {
  (globalThis as Record<string, unknown>).__imul32_out = undefined;
  new Function(code)();
  return (globalThis as Record<string, unknown>).__imul32_out;
}

const IMUL_SOURCE = `
function calc(a, b) { return Math.imul(a, b); }
globalThis.__imul32_out = calc(0x7fffffff, 0x01000193);
`;

describe('IMUL32 lowering (V2-8d)', () => {
  it('matches Math.imul including non-int32 coercion', () => {
    const imul = buildImul();
    const values = [
      0,
      1,
      -1,
      2,
      255,
      65535,
      65536,
      0x7fffffff,
      -0x80000000,
      0x12345678,
      -0x12345678,
      0x01000193,
      1664525,
      0x2c1b3c6d,
      1.5,
      -1.5,
      NaN,
      '7',
      undefined,
    ];
    for (const a of values) {
      for (const b of values) {
        expect(imul(a, b)).toBe(Math.imul(a as number, b as number));
      }
    }
  });

  it('uses the zero-intrinsic multiply in hardened output', () => {
    const hardened = obfuscate(IMUL_SOURCE, { preset: 'hardened', mode: 'full', seed: 3 });
    expect(hardened.code).not.toContain('Math.imul');
    const original = Math.imul;
    const expected = original(0x7fffffff, 0x01000193);
    try {
      Math.imul = (() => {
        throw new Error('imul hooked');
      }) as typeof Math.imul;
      expect(runFull(hardened.code)).toBe(expected);
    } finally {
      Math.imul = original;
    }
    expect(runFull(hardened.code)).toBe(expected);
  });

  it('keeps frozen presets on Math.imul', () => {
    const fast = obfuscate(IMUL_SOURCE, { preset: 'fast', mode: 'full', seed: 3 });
    const original = Math.imul;
    const expected = original(0x7fffffff, 0x01000193);
    try {
      Math.imul = (() => {
        throw new Error('imul hooked');
      }) as typeof Math.imul;
      expect(() => runFull(fast.code)).toThrow(/imul hooked/);
    } finally {
      Math.imul = original;
    }
    expect(runFull(fast.code)).toBe(expected);
  });

  it('synthesizes one prepared module at either profile', () => {
    const prepared = prepareIR(IMUL_SOURCE, { mode: 'full' });
    const fast = synthesizeFromIR(prepared, { preset: 'fast', mode: 'full', seed: 3 });
    const hardened = synthesizeFromIR(prepared, { preset: 'hardened', mode: 'full', seed: 3 });
    const original = Math.imul;
    const expected = original(0x7fffffff, 0x01000193);
    try {
      Math.imul = (() => {
        throw new Error('imul hooked');
      }) as typeof Math.imul;
      expect(() => runFull(fast.code)).toThrow(/imul hooked/);
      expect(runFull(hardened.code)).toBe(expected);
    } finally {
      Math.imul = original;
    }
  });

  it('does not lower a shadowed Math binding', () => {
    const param = obfuscate(
      `
      function calc(Math) { return Math.imul(3, 4); }
      globalThis.__imul32_out = calc({ imul: () => 77 });
      `,
      { preset: 'hardened', mode: 'full', seed: 3 },
    );
    expect(runFull(param.code)).toBe(77);

    const moduleScope = obfuscate(
      `
      const Math = { imul: () => 55 };
      globalThis.__imul32_out = Math.imul(3, 4);
      `,
      { preset: 'hardened', mode: 'full', seed: 3 },
    );
    expect(runFull(moduleScope.code)).toBe(55);
  });
});
