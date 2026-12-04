import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { obfuscate } from '../src/index.js';
import { lowerProgram } from '../src/ir/lower.js';
import { deserializeProgram, serializeProgram } from '../src/pack/serialize.js';
import { runRegisterPipeline } from '../src/pipeline/register.js';
import type { PipelineRecipe } from '../src/pipeline/presets.js';

const RECIPE: PipelineRecipe = {
  version: 'v2',
  nodeCount: 1,
  fuse: true,
  dynamicSuperops: false,
};

const FULL_SOURCE = `
  const table = { "__vmify_hidden_key": "__vmify_hidden_value" };
  globalThis.__blind_out = table["__vmify_hidden_key"];
`;

const SELECTIVE_SOURCE = `
  function read() {
    "use vmify";
    const table = { "__vmify_hidden_key": "__vmify_hidden_value" };
    return table["__vmify_hidden_key"];
  }
  globalThis.__blind_out = read();
`;

const UNICODE_SOURCE = `
  const table = { "키": "\\uD800x" };
  globalThis.__blind_out = table["키"] + "😀";
`;

function runFull(code: string): unknown {
  (globalThis as Record<string, unknown>).__blind_out = undefined;
  new Function(code)();
  return (globalThis as Record<string, unknown>).__blind_out;
}

describe('string and key blinding (M3.1b)', () => {
  for (const packaging of ['literal', 'packed'] as const) {
    it(`hides full-mode source keys and strings in ${packaging} output`, () => {
      const result = obfuscate(FULL_SOURCE, {
        preset: 'balanced',
        mode: 'full',
        packaging,
        seed: 7,
      });
      expect(result.code).not.toContain('__vmify_hidden_key');
      expect(result.code).not.toContain('__vmify_hidden_value');
      expect(runFull(result.code)).toBe('__vmify_hidden_value');
    });
  }

  it('hides VM constants in selective output while keeping the native stub', () => {
    const result = obfuscate(SELECTIVE_SOURCE, { preset: 'balanced', seed: 11 });
    expect(result.code).not.toContain('__vmify_hidden_key');
    expect(result.code).not.toContain('__vmify_hidden_value');
    expect(runFull(result.code)).toBe('__vmify_hidden_value');
  });

  for (const mode of ['utf16', 'wtf8'] as const) {
    for (const packaging of ['literal', 'packed'] as const) {
      it(`round-trips non-BMP and lone surrogates with ${mode}/${packaging}`, () => {
        const result = obfuscate(UNICODE_SOURCE, {
          preset: 'balanced',
          mode: 'full',
          packaging,
          seed: 13,
          profile: { keyBlindingMode: mode },
        });
        expect(result.code).not.toContain('키');
        expect(result.code).not.toContain('😀');
        expect(runFull(result.code)).toBe('\uD800x😀');
      });
    }
  }

  it('round-trips compressed packed output with blinding', () => {
    const values = Array.from(
      { length: 48 },
      (_, index) => `__vmify_hidden_value_${String(index)}`,
    );
    const source = `
      function fold(n) { let s = 0; for (let i = 0; i < n; i++) s = (s * 31 + i) | 0; return s; }
      const parts = [${values.map((value) => JSON.stringify(value)).join(',')}];
      globalThis.__blind_out = fold(50) + parts.join("|").length;
    `;
    const result = obfuscate(source, {
      preset: 'balanced',
      mode: 'full',
      packaging: 'packed',
      seed: 17,
    });
    expect(result.code).not.toContain('__vmify_hidden_value_0');
    let expected = 0;
    for (let i = 0; i < 50; i++) expected = (expected * 31 + i) | 0;
    expected += 47 + values.reduce((total, value) => total + value.length, 0);
    expect(runFull(result.code)).toBe(expected);
  });

  it('changes the literal bundle between blinding modes', () => {
    const options = { preset: 'balanced' as const, mode: 'full' as const, packaging: 'literal' as const, seed: 13 };
    const utf16 = obfuscate(UNICODE_SOURCE, { ...options, profile: { keyBlindingMode: 'utf16' } });
    const wtf8 = obfuscate(UNICODE_SOURCE, { ...options, profile: { keyBlindingMode: 'wtf8' } });
    expect(utf16.code).not.toBe(wtf8.code);
  });

  for (const mode of ['utf16', 'wtf8'] as const) {
    it(`round-trips the blinded wire tag for ${mode}`, () => {
      const parsed = parseSync('blind.mjs', FULL_SOURCE, {
        sourceType: 'module',
        preserveParens: false,
      });
      if (parsed.errors.length > 0) throw new Error('fixture does not parse');
      const module = lowerProgram(parsed.program, { sourceType: 'module' }).module;
      const program = runRegisterPipeline(module, RECIPE, {
        seed: 7,
        nodeCount: 1,
      }).compilation.program;
      const blinded = serializeProgram(program, { seed: 7, stringBlinding: mode });
      expect(Buffer.from(blinded).includes(Buffer.from('__vmify_hidden_key'))).toBe(false);
      const restored = deserializeProgram(blinded);
      const values = restored.functions.flatMap((fn) =>
        fn.nodes?.length ? fn.nodes.flatMap((node) => node.consts) : fn.consts,
      );
      expect(values).toContain('__vmify_hidden_key');
    });
  }
});
