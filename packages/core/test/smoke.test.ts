import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_CALL_DEPTH, obfuscate } from '../src/index.js';

describe('@vmify/core public obfuscate() API', () => {
  it('virtualizes "use vmify" targets and returns normalized metadata', () => {
    const src = `export function add(a, b) { "use vmify"; return a + b; }`;
    const res = obfuscate(src, { preset: 'fast', seed: 'phase1' });

    expect(res.code).not.toBe(src);
    expect(res.code).not.toContain('use vmify');
    expect(res.code).toContain('export function add');
    expect(res.metadata.preset).toBe('fast');
    expect(res.metadata.mode).toBe('selective');
    expect(res.metadata.virtualizedFunctions).toEqual(['add']);
    expect(typeof res.metadata.seed).toBe('number');
    expect(DEFAULT_MAX_CALL_DEPTH).toBe(12_000);
  });

  it('leaves unmarked files unchanged in selective mode', () => {
    const src = `export function plain(x) { return x * 2; }`;
    const res = obfuscate(src);
    expect(res.code).toBe(src);
    expect(res.metadata.virtualizedFunctions).toEqual([]);
  });

  it('throws SyntaxError on invalid JavaScript', () => {
    expect(() => obfuscate('function broken( {')).toThrow(SyntaxError);
  });

  it('rejects duplicate lexical declarations', () => {
    expect(() => obfuscate('let x = 1; let x = 2;')).toThrow(SyntaxError);
  });

  it('allows valid var redeclaration and block shadowing', () => {
    expect(() => obfuscate('var x = 1; var x = 2;')).not.toThrow();
    expect(() => obfuscate('let x = 1; { let x = 2; }')).not.toThrow();
  });

  it('rejects non-positive maxCallDepth', () => {
    expect(() => obfuscate('1 + 1;', { maxCallDepth: 0 })).toThrow(RangeError);
    expect(() => obfuscate('1 + 1;', { maxCallDepth: -10 })).toThrow(RangeError);
  });
});
