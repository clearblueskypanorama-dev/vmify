import { describe, expect, it } from 'vitest';
import { obfuscate } from '../src/index.js';
import { assertSupportedOptions, type ObfuscateOptions } from '../src/options.js';

/** Options that are declared but not wired; enabling one must fail loudly. */
const UNIMPLEMENTED = [
  'runtimeSynthesis',
  'allowPreludeHop',
  'aggressiveTrap',
  'degradeOnTamper',
] as const satisfies readonly (keyof ObfuscateOptions)[];

describe('unsupported obfuscate options', () => {
  for (const name of UNIMPLEMENTED) {
    it(`rejects ${name}: true`, () => {
      expect(() => obfuscate('out = 1;', { [name]: true })).toThrow(/"\w+" is not implemented yet/);
      expect(() => obfuscate('out = 1;', { [name]: true })).toThrow(name);
    });

    it(`accepts ${name}: false`, () => {
      expect(() => obfuscate('out = 1;', { [name]: false })).not.toThrow();
    });
  }

  it('names every requested option in one error', () => {
    expect(() =>
      assertSupportedOptions({ runtimeSynthesis: true, aggressiveTrap: true }),
    ).toThrow(/"runtimeSynthesis", "aggressiveTrap" are not implemented yet/);
  });

  it('normalizes the implemented per-call alias into the profile', () => {
    const balanced = obfuscate('out = 1;', {
      preset: 'balanced',
      perCallDecode: true,
    });
    expect(balanced.metadata.profile.perCallDecode).toBe(true);
    const hardened = obfuscate('out = 1;', {
      preset: 'hardened',
      perCallDecode: false,
    });
    expect(hardened.metadata.profile.perCallDecode).toBe(false);
  });

  it('normalizes the implemented fiber alias into the profile', () => {
    const balanced = obfuscate('out = 1;', {
      preset: 'balanced',
      fiberInterleaving: true,
      profile: { decoyRatio: 0.15 },
    });
    expect(balanced.metadata.profile.fiberInterleaving).toBe(true);
    expect(balanced.metadata.profile.decoyRatio).toBe(0.15);
    const hardened = obfuscate('out = 1;', {
      preset: 'hardened',
      fiberInterleaving: false,
    });
    expect(hardened.metadata.profile).toMatchObject({
      fiberInterleaving: false,
      decoyRatio: 0,
    });
  });

  it('rejects conflicting tamper responses before the milestone check', () => {
    expect(() =>
      assertSupportedOptions({ aggressiveTrap: true, degradeOnTamper: true }),
    ).toThrow(/mutually exclusive/);
  });

  it('rejects conflicts between top-level aliases and profile overrides', () => {
    expect(() =>
      assertSupportedOptions({
        aggressiveTrap: true,
        profile: { tamperResponse: 'degrade' },
      }),
    ).toThrow(/conflicts with profile\.tamperResponse/);
    expect(() =>
      assertSupportedOptions({
        degradeOnTamper: false,
        profile: { tamperResponse: 'degrade' },
      }),
    ).toThrow(/conflicts with profile\.tamperResponse/);
    expect(() =>
      assertSupportedOptions({
        fiberInterleaving: false,
        profile: { fiberInterleaving: true },
      }),
    ).toThrow(/conflicts with profile\.fiberInterleaving/);
    expect(() =>
      assertSupportedOptions({
        perCallDecode: false,
        profile: { perCallDecode: true },
      }),
    ).toThrow(/conflicts with profile\.perCallDecode/);
  });

  it('is a no-op for implemented options', () => {
    expect(() =>
      assertSupportedOptions({
        preset: 'hardened',
        mode: 'full',
        seed: 7,
        maxCallDepth: 100,
        preserveMetadata: false,
      }),
    ).not.toThrow();
  });
});
