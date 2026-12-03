import { describe, expect, it } from 'vitest';
import { obfuscate, prepareIR, synthesizeFromIR, type PreparedModule } from '../src/index.js';

const FULL = `
let s = 0;
for (let i = 0; i < 8; i++) s += i * 3;
function helper(x) { return x + 1; }
globalThis.__prepared_out = helper(s);
`;

const SELECTIVE = `
let outer = 2;
function add(x) {
  "use vmify";
  let s = 0;
  for (let i = 0; i < x; i++) s += outer + i;
  return s;
}
export const result = add(3);
`;

const CHAOS_SELECTIVE = `
let outer = 2;
function add(x) {
  "use vmify";
  let s = 0;
  for (let i = 0; i < x; i++) {
    if (i % 3 === 0) s += outer + i;
    else s -= i;
  }
  return s;
}
globalThis.__prepared_chaos_out = add(9);
`;

function roundTrip(prepared: PreparedModule): PreparedModule {
  return JSON.parse(JSON.stringify(prepared)) as PreparedModule;
}

describe('PreparedModule (M2.1c)', () => {
  it('keeps full-mode output byte-identical after a JSON round-trip', () => {
    const prepared = prepareIR(FULL, { mode: 'full' });
    const copy = roundTrip(prepared);
    const options = { preset: 'balanced' as const, seed: 'roundtrip' };
    expect(synthesizeFromIR(copy, options).code).toBe(synthesizeFromIR(prepared, options).code);
    expect(synthesizeFromIR(copy, options).metadata).toEqual(
      synthesizeFromIR(prepared, options).metadata,
    );
  });

  it('keeps selective output byte-identical after a JSON round-trip and matches obfuscate()', () => {
    const options = { preset: 'balanced' as const, seed: 7 };
    const prepared = prepareIR(SELECTIVE, { mode: 'selective' });
    const copy = roundTrip(prepared);
    const synthesized = synthesizeFromIR(prepared, options);
    expect(synthesizeFromIR(copy, options).code).toBe(synthesized.code);
    expect(synthesized.code).toBe(obfuscate(SELECTIVE, options).code);
  });

  it('keeps chaos digests valid after selective id relocation', () => {
    const prepared = prepareIR(CHAOS_SELECTIVE, { mode: 'selective' });
    const copy = roundTrip(prepared);
    const options = { preset: 'balanced' as const, seed: 11 };
    const synthesized = synthesizeFromIR(copy, options);
    expect(synthesized.code).toBe(synthesizeFromIR(prepared, options).code);
    expect(synthesized.code).toContain('_ch');
    (globalThis as Record<string, unknown>).__prepared_chaos_out = undefined;
    new Function(synthesized.code)();
    expect((globalThis as Record<string, unknown>).__prepared_chaos_out).toBe(-12);
  });

  it('matches obfuscate() for every preset in full mode', () => {    const prepared = prepareIR(FULL, { mode: 'full' });
    for (const preset of ['fast', 'balanced', 'hardened'] as const) {
      const options = { mode: 'full' as const, preset, seed: 3 };
      expect(synthesizeFromIR(prepared, options).code).toBe(obfuscate(FULL, options).code);
    }
  });

  it('serializes special numeric constants without turning them into null', () => {
    const prepared = prepareIR('globalThis.__prepared_out = 1;', { mode: 'full' });
    prepared.module.constants.push(
      { kind: 'number', value: 'NaN' },
      { kind: 'number', value: 'Infinity' },
      { kind: 'number', value: '-Infinity' },
      { kind: 'number', value: '-0' },
    );
    expect(() => JSON.stringify(prepared)).not.toThrow();
    const copy = roundTrip(prepared);
    const options = { preset: 'balanced' as const, seed: 1 };
    expect(synthesizeFromIR(copy, options).code).toBe(synthesizeFromIR(prepared, options).code);
  });

  it('executes a prepared full module', () => {
    const prepared = prepareIR(FULL, { mode: 'full' });
    const result = synthesizeFromIR(prepared, { preset: 'fast', seed: 1 });
    delete (globalThis as Record<string, unknown>).__prepared_out;
    new Function(`${result.code}`)();
    expect((globalThis as Record<string, unknown>).__prepared_out).toBe(85);
    delete (globalThis as Record<string, unknown>).__prepared_out;
  });

  it('decodes special constants through the JSON form', () => {
    const prepared = prepareIR('globalThis.__prepared_out = 1;', { mode: 'full' });
    const index = prepared.module.constants.findIndex(
      (constant) => constant.kind === 'number' && constant.value === '1',
    );
    expect(index).toBeGreaterThanOrEqual(0);
    prepared.module.constants[index] = { kind: 'number', value: '-0' };
    const copy = roundTrip(prepared);
    const result = synthesizeFromIR(copy, { preset: 'fast', seed: 1 });
    delete (globalThis as Record<string, unknown>).__prepared_out;
    new Function(`${result.code}`)();
    expect(Object.is((globalThis as Record<string, unknown>).__prepared_out, -0)).toBe(true);
    delete (globalThis as Record<string, unknown>).__prepared_out;
  });

  it('rejects unknown schema versions', () => {
    const prepared = prepareIR(FULL, { mode: 'full' });
    expect(() =>
      synthesizeFromIR({ ...prepared, schemaVersion: 1 } as unknown as PreparedModule),
    ).toThrow(/schemaVersion/);
    expect(() =>
      synthesizeFromIR({ ...prepared, runtimeFnName: '' } as unknown as PreparedModule),
    ).toThrow(/runtimeFnName/);
  });

  it('stores prepare-owned options and ignores synthesis options', () => {
    const a = prepareIR(FULL, { mode: 'full', maxCallDepth: 5000 });
    const b = prepareIR(FULL, { mode: 'full', maxCallDepth: 5000 });
    expect(a.maxCallDepth).toBe(5000);
    expect(a).toEqual(b);
    expect(() => prepareIR(FULL, { mode: 'full', maxCallDepth: 0 })).toThrow(/maxCallDepth/);
  });

  it('applies and records profile overrides deterministically', () => {
    const prepared = prepareIR(FULL, { mode: 'full' });
    const options = {
      preset: 'balanced' as const,
      seed: 9,
      profile: { pi: false, chaos: { enabled: false } },
    };
    const first = synthesizeFromIR(prepared, options);
    const second = synthesizeFromIR(roundTrip(prepared), options);
    expect(second.code).toBe(first.code);
    expect(second.metadata.profile).toEqual(first.metadata.profile);
    expect(first.metadata.profile.pi).toBe(false);
    expect(first.metadata.profile.chaos.enabled).toBe(false);
    expect(first.code).not.toContain('_ch');
    delete (globalThis as Record<string, unknown>).__prepared_out;
    new Function(`${first.code}`)();
    expect((globalThis as Record<string, unknown>).__prepared_out).toBe(85);
    delete (globalThis as Record<string, unknown>).__prepared_out;
  });

  it('rejects script sourceType in full mode instead of silently promoting to module', () => {
    expect(() => prepareIR('var x = 1;', { mode: 'full', sourceType: 'script' })).toThrow(
      /only module mode/i,
    );
  });
});
