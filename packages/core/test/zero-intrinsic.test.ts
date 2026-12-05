import { describe, expect, it } from 'vitest';
import { HELPER_IMUL32 } from '../src/codec/runtime-helpers.js';
import { obfuscate } from '../src/index.js';
import {
  createRuntimeBuildSession,
  printStatements,
} from '../src/js-ast/index.js';

async function importEsm(code: string): Promise<Record<string, unknown>> {
  const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  return (await import(url)) as Record<string, unknown>;
}

function runFull(code: string): unknown {
  (globalThis as Record<string, unknown>).__zero_intrinsic_out = undefined;
  new Function(code)();
  return (globalThis as Record<string, unknown>).__zero_intrinsic_out;
}

function buildImul(): (a: number, b: number) => number {
  const session = createRuntimeBuildSession({ seed: 1, zeroIntrinsicCore: true });
  const fn = session.context.useHelper(HELPER_IMUL32);
  const source = printStatements(session.topStatements(), session.arena);
  return new Function(`${source}; return ${session.arena.nameOf(fn)};`)() as (
    a: number,
    b: number,
  ) => number;
}

describe('0-intrinsic security core (V2-8a)', () => {
  it('computes imul32 exactly without Math.imul', () => {
    const imul = buildImul();
    const values = [
      0, 1, -1, 2, 255, 65535, 65536, 0x7fffffff, -0x80000000, 0x12345678,
      -0x12345678, 0x01000193, 1664525, 0x2c1b3c6d,
    ];
    for (const a of values) {
      for (const b of values) {
        expect(imul(a, b)).toBe(Math.imul(a, b));
      }
    }
  });

  it('decodes padded and unpadded literals in hardened output', () => {
    for (let length = 1; length <= 9; length++) {
      const value = 'x'.repeat(length - 1) + '!';
      for (const packaging of ['literal', 'packed'] as const) {
        const out = obfuscate(
          `globalThis.__zero_intrinsic_out = ${JSON.stringify(value)};`,
          { preset: 'hardened', mode: 'full', seed: 5, packaging },
        );
        expect(runFull(out.code)).toBe(value);
      }
    }
    const unicode = 'Ű\uD800x';
    const out = obfuscate(
      `globalThis.__zero_intrinsic_out = ${JSON.stringify(unicode)};`,
      { preset: 'hardened', mode: 'full', seed: 5, packaging: 'literal' },
    );
    expect(runFull(out.code)).toBe(unicode);
  });

  it('restores palette strings without String.fromCharCode', () => {
    const out = obfuscate(
      `globalThis.__zero_intrinsic_out = "Error" + " Ű";`,
      { preset: 'hardened', mode: 'full', seed: 5, packaging: 'literal' },
    );
    expect(out.code).not.toContain('fromCharCode');
    const original = String.fromCharCode;
    try {
      String.fromCharCode = (() => {
        throw new Error('fromCharCode hooked');
      }) as typeof String.fromCharCode;
      expect(runFull(out.code)).toBe('Error Ű');
    } finally {
      String.fromCharCode = original;
    }
  });

  it('decodes packed constRecord palette strings under a hooked fromCharCode', () => {
    const out = obfuscate(
      `globalThis.__zero_intrinsic_out = "Error" + " Ű";`,
      { preset: 'hardened', mode: 'full', seed: 5, packaging: 'packed' },
    );
    expect(out.metadata.profile.constRecord).toBe(true);
    const original = String.fromCharCode;
    try {
      String.fromCharCode = (() => {
        throw new Error('fromCharCode hooked');
      }) as typeof String.fromCharCode;
      expect(runFull(out.code)).toBe('Error Ű');
    } finally {
      String.fromCharCode = original;
    }
  });

  it('decodes packed constRecord per-call strings through the palette', () => {
    const out = obfuscate(
      `
      let text = "";
      const parts = ["ab", "cd", "ef"];
      for (let i = 0; i < parts.length; i++) text += parts[i];
      globalThis.__zero_intrinsic_out = text;
      `,
      {
        preset: 'hardened',
        mode: 'full',
        seed: 5,
        packaging: 'packed',
        profile: { perCallDecode: true },
      },
    );
    expect(out.metadata.profile.constRecord).toBe(true);
    expect(runFull(out.code)).toBe('abcdef');
  });

  it('drops hookable built-ins from the hardened security core', () => {
    for (const packaging of ['literal', 'packed'] as const) {
      const out = obfuscate(
        `globalThis.__zero_intrinsic_out = "Error" + String(12);`,
        { preset: 'hardened', mode: 'full', seed: 5, packaging },
      );
      expect(out.code).not.toContain('charCodeAt');
      if (packaging === 'literal') expect(out.code).not.toContain('fromCharCode');
      expect(out.code).not.toContain('DataView');
      expect(out.code).not.toContain('getFloat64');
      expect(out.code).not.toContain('Object.defineProperties');
      expect(out.code).not.toMatch(/\bMap\b/);
    }
  });

  it('decodes per-call strings through the palette', () => {
    const out = obfuscate(
      `
      let text = "";
      const parts = ["ab", "cd", "ef"];
      for (let i = 0; i < parts.length; i++) text += parts[i];
      globalThis.__zero_intrinsic_out = text;
      `,
      {
        preset: 'hardened',
        mode: 'full',
        seed: 5,
        packaging: 'literal',
        profile: { perCallDecode: true },
      },
    );
    expect(out.code).not.toContain('fromCharCode');
    expect(runFull(out.code)).toBe('abcdef');
  });

  it('keeps the pair-array env bridge live in hardened selective output', async () => {
    const mod = await importEsm(
      obfuscate(
        `
        let n = 1;
        export const fixed = 7;
        export function inc() {
          "use vmify";
          n += 10;
          return n;
        }
        export function bumpConst() {
          "use vmify";
          fixed = 9;
          return fixed;
        }
        `,
        { preset: 'hardened', seed: 5 },
      ).code,
    );
    expect((mod.inc as () => number)()).toBe(11);
    expect((mod.inc as () => number)()).toBe(21);
    expect(() => (mod.bumpConst as () => number)()).toThrow(
      /Assignment to constant variable/,
    );
  });
});
