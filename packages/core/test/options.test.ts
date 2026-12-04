import { describe, expect, it } from 'vitest';
import { obfuscate } from '../src/index.js';
import { assertSupportedOptions } from '../src/options.js';

describe('Phase 4 option aliases (M4.5)', () => {
  it('accepts every Phase 4 alias', () => {
    for (const name of [
      'fiberInterleaving',
      'perCallDecode',
      'runtimeSynthesis',
      'allowPreludeHop',
      'aggressiveTrap',
      'degradeOnTamper',
    ] as const) {
      expect(() => obfuscate('out = 1;', { [name]: false })).not.toThrow();
    }
  });

  it('normalizes synthesis and prelude-hop aliases into the profile', () => {
    const hardened = obfuscate('out = 1;', {
      preset: 'hardened',
      runtimeSynthesis: true,
      allowPreludeHop: true,
    });
    expect(hardened.metadata.profile).toMatchObject({
      runtimeSynthesis: true,
      allowPreludeHop: true,
    });

    const balanced = obfuscate('out = 1;', {
      preset: 'balanced',
      runtimeSynthesis: true,
      allowPreludeHop: true,
      profile: { asyncMeshHopping: true },
    });
    expect(balanced.metadata.profile).toMatchObject({
      runtimeSynthesis: true,
      allowPreludeHop: true,
    });
  });

  it('normalizes tamper aliases into a single response tier', () => {
    const trap = obfuscate('out = 1;', { preset: 'hardened', aggressiveTrap: true });
    expect(trap.metadata.profile.tamperResponse).toBe('trap');
    const degrade = obfuscate('out = 1;', {
      preset: 'hardened',
      degradeOnTamper: true,
    });
    expect(degrade.metadata.profile.tamperResponse).toBe('degrade');
    const passive = obfuscate('out = 1;', { preset: 'hardened' });
    expect(passive.metadata.profile.tamperResponse).toBe('passive');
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
    expect(() =>
      assertSupportedOptions({
        runtimeSynthesis: false,
        profile: { runtimeSynthesis: true },
      }),
    ).toThrow(/conflicts with profile\.runtimeSynthesis/);
    expect(() =>
      assertSupportedOptions({
        allowPreludeHop: false,
        profile: { allowPreludeHop: true },
      }),
    ).toThrow(/conflicts with profile\.allowPreludeHop/);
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
