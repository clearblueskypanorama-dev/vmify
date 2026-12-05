import { describe, expect, it } from 'vitest';
import { obfuscate } from '../src/index.js';
import { MESH_PROFILES, resolveMeshProfile } from '../src/mesh/profile.js';

const SOURCE = `
  let s = 0;
  for (let i = 0; i < 8; i++) s += i;
  globalThis.__profile_out = s;
`;

describe('MeshProfile defaults (M3.0)', () => {
  it('keeps the legacy preset flags', () => {
    expect(MESH_PROFILES.fast).toMatchObject({
      engines: false,
      pi: false,
      integrity: false,
      seal: false,
      chaos: { enabled: false, maxHops: 1, engines: [] },
    });
    expect(MESH_PROFILES.balanced).toMatchObject({
      engines: true,
      pi: true,
      integrity: true,
      seal: true,
      chaos: {
        enabled: true,
        maxHops: 1,
        engines: ['braid', 'map-queue', 'combinator-spine'],
        budgetBytes: 4096,
      },
    });
    expect(MESH_PROFILES.hardened.chaos.maxHops).toBe(3);
    expect(MESH_PROFILES.hardened.chaos.boundaryEntanglement).toBe(true);
    expect(MESH_PROFILES.balanced.chaos.boundaryEntanglement).toBe(false);
  });

  it('enables the 0-intrinsic core only for hardened (V2-8a)', () => {
    expect(MESH_PROFILES.fast.zeroIntrinsicCore).toBe(false);
    expect(MESH_PROFILES.balanced.zeroIntrinsicCore).toBe(false);
    expect(MESH_PROFILES.hardened.zeroIntrinsicCore).toBe(true);
    expect(MESH_PROFILES.balanced.captureIntrinsics).toBe(true);
    expect(resolveMeshProfile('hardened').chaos.engines).not.toContain('map-queue');
    expect(resolveMeshProfile('balanced').chaos.engines).toContain('map-queue');
  });

  it('merges nested chaos fields without dropping sibling defaults', () => {
    const profile = resolveMeshProfile('hardened', {
      pi: false,
      chaos: { maxHops: 1 },
    });
    expect(profile.pi).toBe(false);
    expect(profile.seal).toBe(true);
    expect(profile.chaos.maxHops).toBe(1);
    expect(profile.chaos.engines).toEqual([
      'braid',
      'gen-ping-pong',
      'combinator-spine',
      'invertible-dag',
    ]);
    expect(profile.chaos.budgetBytes).toBe(4096);
  });

  it('returns an isolated profile object', () => {
    const first = resolveMeshProfile('balanced');
    (first.chaos.engines as string[]).pop();
    expect(resolveMeshProfile('balanced').chaos.engines).toHaveLength(3);
  });

  it('records the resolved profile in metadata', () => {
    const output = obfuscate(SOURCE, { preset: 'balanced', profile: { pi: false }, seed: 1 });
    expect(output.metadata.profile).toEqual(resolveMeshProfile('balanced', { pi: false }));
    const hardened = obfuscate(SOURCE, { preset: 'hardened', seed: 1 });
    expect(hardened.metadata.profile).toEqual(resolveMeshProfile('hardened'));
    expect(hardened.metadata.profile.chaos.boundaryEntanglement).toBe(true);
  });
});

describe('MeshProfile validation (M3.0)', () => {
  it('rejects any profile override with the fast preset', () => {
    expect(() => obfuscate(SOURCE, { preset: 'fast', profile: {} })).toThrow(RangeError);
    expect(() => obfuscate(SOURCE, { preset: 'fast', profile: { pi: true } })).toThrow(
      /profile overrides are not supported/,
    );
  });

  it('rejects seal without the integrity chain', () => {
    expect(() =>
      obfuscate(SOURCE, { preset: 'balanced', profile: { integrity: false } }),
    ).toThrow(/seal: true requires/);
  });

  it('enables ISA permutation and key blinding for balanced and hardened', () => {
    expect(MESH_PROFILES.balanced.isaPermutation).toBe(true);
    expect(MESH_PROFILES.hardened.isaPermutation).toBe(true);
    expect(resolveMeshProfile('balanced').isaPermutation).toBe(true);
    expect(resolveMeshProfile('balanced').keyBlinding).toBe(true);
    expect(resolveMeshProfile('balanced').keyBlindingMode).toBe('utf16');
    expect(() => resolveMeshProfile('balanced', { engines: false })).toThrow(
      /isaPermutation: true requires profile.engines/,
    );
    expect(() =>
      resolveMeshProfile('balanced', { keyBlindingMode: 'utf99' as never }),
    ).toThrow(/keyBlindingMode/);
  });

  it('restricts handler MBA and merged handlers to hardened', () => {
    expect(() =>
      obfuscate(SOURCE, { preset: 'balanced', profile: { handlerMba: true } }),
    ).toThrow(/preset "hardened"/);
    expect(() =>
      obfuscate(SOURCE, { preset: 'balanced', profile: { mergedHandlers: true } }),
    ).toThrow(/preset "hardened"/);
    expect(MESH_PROFILES.hardened.handlerMba).toBe(true);
    expect(MESH_PROFILES.hardened.mergedHandlers).toBe(true);
    expect(MESH_PROFILES.balanced.handlerMba).toBe(false);
    expect(MESH_PROFILES.balanced.mergedHandlers).toBe(false);
  });

  it('enables engine-independent operand permutation only for hardened', () => {
    expect(MESH_PROFILES.fast.operandPermutation).toBe(false);
    expect(MESH_PROFILES.balanced.operandPermutation).toBe(false);
    expect(MESH_PROFILES.hardened.operandPermutation).toBe(true);
    expect(() =>
      resolveMeshProfile('balanced', { operandPermutation: true }),
    ).toThrow(/preset "hardened"/);
    expect(() =>
      resolveMeshProfile('hardened', { operandPermutation: true, isaPermutation: false }),
    ).toThrow(/operandPermutation: true requires profile.isaPermutation/);
  });

  it('enables thermal mixed partitioning only for hardened', () => {
    expect(MESH_PROFILES.fast.thermalPartition).toBe(false);
    expect(MESH_PROFILES.balanced.thermalPartition).toBe(false);
    expect(MESH_PROFILES.hardened.thermalPartition).toBe(true);
    expect(() =>
      resolveMeshProfile('hardened', { thermalPartition: true, engines: false }),
    ).toThrow(/thermalPartition: true requires profile.engines/);
  });

  it('bounds the adaptive engine pool per preset (V2-8b-3b)', () => {
    expect(MESH_PROFILES.fast.maxEngines).toBe(1);
    expect(MESH_PROFILES.balanced.maxEngines).toBe(4);
    expect(MESH_PROFILES.hardened.maxEngines).toBe(6);
    expect(resolveMeshProfile('hardened', { maxEngines: 16 }).maxEngines).toBe(16);
    expect(() => resolveMeshProfile('hardened', { maxEngines: 17 })).toThrow(
      /maxEngines must be an integer in 1\.\.16/,
    );
    expect(() => resolveMeshProfile('hardened', { maxEngines: 0 })).toThrow(
      /maxEngines must be an integer in 1\.\.16/,
    );
    expect(() => resolveMeshProfile('balanced', { maxEngines: 6 })).toThrow(
      /maxEngines is fixed at 4/,
    );
  });

  it('enables cold semantic superops only for hardened', () => {
    expect(MESH_PROFILES.fast.coldSuperops).toBe(false);
    expect(MESH_PROFILES.balanced.coldSuperops).toBe(false);
    expect(MESH_PROFILES.hardened.coldSuperops).toBe(true);
    expect(() =>
      resolveMeshProfile('balanced', { coldSuperops: true, dynamicSuperops: false }),
    ).toThrow(/coldSuperops: true requires profile.dynamicSuperops/);
    expect(
      resolveMeshProfile('balanced', { coldSuperops: true }).coldSuperops,
    ).toBe(true);
  });

  it('enables constRecord only for hardened', () => {
    expect(MESH_PROFILES.fast.constRecord).toBe(false);
    expect(MESH_PROFILES.balanced.constRecord).toBe(false);
    expect(MESH_PROFILES.hardened.constRecord).toBe(true);
    expect(() => resolveMeshProfile('balanced', { constRecord: true })).toThrow(
      /constRecord: true requires preset "hardened"/,
    );
    expect(() =>
      resolveMeshProfile('hardened', { constRecord: true, zeroIntrinsicCore: false }),
    ).toThrow(/constRecord: true requires profile.zeroIntrinsicCore: true/);
  });

  it('enables entangled canopy and rolling fetch only for hardened', () => {
    expect(MESH_PROFILES.fast.entangledCanopy).toBe(false);
    expect(MESH_PROFILES.balanced.entangledCanopy).toBe(false);
    expect(MESH_PROFILES.hardened.entangledCanopy).toBe(true);
    expect(MESH_PROFILES.fast.rollingFetch).toBe(false);
    expect(MESH_PROFILES.balanced.rollingFetch).toBe(false);
    expect(MESH_PROFILES.hardened.rollingFetch).toBe(true);
    expect(() => resolveMeshProfile('balanced', { entangledCanopy: true })).toThrow(
      /entangledCanopy: true requires preset "hardened"/,
    );
    expect(() =>
      resolveMeshProfile('hardened', {
        rollingFetch: true,
        chaos: { enabled: false },
      }),
    ).toThrow(/rollingFetch: true requires profile\.chaos\.enabled/);
    expect(() => resolveMeshProfile('hardened', { rollingFetch: true, seal: false })).toThrow(
      /rollingFetch: true requires profile\.seal/,
    );
  });

  it('enables hot-loop domain encoding only for hardened chaos boundaries', () => {
    expect(MESH_PROFILES.fast.hotLoopDomainEncode).toBe(false);
    expect(MESH_PROFILES.balanced.hotLoopDomainEncode).toBe(false);
    expect(MESH_PROFILES.hardened.hotLoopDomainEncode).toBe(true);
    expect(() => resolveMeshProfile('balanced', { hotLoopDomainEncode: true })).toThrow(
      /hotLoopDomainEncode: true requires preset "hardened"/,
    );
    expect(() =>
      resolveMeshProfile('hardened', {
        hotLoopDomainEncode: true,
        chaos: { boundaryEntanglement: false },
      }),
    ).toThrow(/hotLoopDomainEncode: true requires profile\.chaos\.boundaryEntanglement/);
  });

  it('enables dynamic superops for balanced and hardened but not fast', () => {
    expect(MESH_PROFILES.fast.dynamicSuperops).toBe(false);
    expect(MESH_PROFILES.balanced.dynamicSuperops).toBe(true);
    expect(MESH_PROFILES.hardened.dynamicSuperops).toBe(true);
    expect(
      resolveMeshProfile('balanced', { dynamicSuperops: false }).dynamicSuperops,
    ).toBe(false);
  });

  it('restricts boundary entanglement to hardened and the DAG engine', () => {
    expect(() =>
      obfuscate(SOURCE, {
        preset: 'balanced',
        profile: { chaos: { boundaryEntanglement: true } },
      }),
    ).toThrow(/preset "hardened"/);
    expect(() =>
      resolveMeshProfile('hardened', {
        chaos: { boundaryEntanglement: true, engines: ['braid', 'map-queue'] },
      }),
    ).toThrow(/invertible-dag/);
    expect(
      resolveMeshProfile('hardened', { chaos: { boundaryEntanglement: true } }).chaos
        .boundaryEntanglement,
    ).toBe(true);
  });

  it('accepts the synthesized engines and rejects unknown names', () => {
    expect(
      resolveMeshProfile('balanced', { chaos: { engines: ['combinator-spine'] } }).chaos.engines,
    ).toEqual(['combinator-spine']);
    expect(
      resolveMeshProfile('hardened', { chaos: { engines: ['invertible-dag'] } }).chaos.engines,
    ).toEqual(['invertible-dag']);
    expect(() =>
      resolveMeshProfile('balanced', { chaos: { engines: ['typo-engine' as never] } }),
    ).toThrow(/not available/);
  });

  it('rejects empty pools and invalid budgets', () => {
    expect(() =>
      resolveMeshProfile('balanced', { chaos: { enabled: true, engines: [] } }),
    ).toThrow(/non-empty/);
    expect(() => resolveMeshProfile('balanced', { chaos: { budgetBytes: 0 } })).toThrow(
      /positive integer/,
    );
    expect(() =>
      resolveMeshProfile('balanced', { chaos: { maxHops: 2 as never } }),
    ).toThrow(/1 or 3/);
  });
});

describe('MeshProfile Phase 4 defaults (M4.0)', () => {
  it('keeps Phase 4 defaults per milestone', () => {
    for (const preset of ['fast', 'balanced'] as const) {
      expect(MESH_PROFILES[preset]).toMatchObject({
        asyncMeshHopping: false,
        asyncHopBudget: 0,
        fiberInterleaving: false,
        fiberSliceBudget: 128,
        decoyRatio: 0,
        perCallDecode: false,
        runtimeSynthesis: false,
        allowPreludeHop: false,
        tamperResponse: 'passive',
      });
    }
    expect(MESH_PROFILES.hardened).toMatchObject({
      asyncMeshHopping: true,
      asyncHopBudget: 8,
      fiberInterleaving: true,
      fiberSliceBudget: 128,
      decoyRatio: 0.35,
      perCallDecode: false,
      runtimeSynthesis: false,
      allowPreludeHop: false,
      tamperResponse: 'degrade',
    });
  });

  it('allows fiber interleaving on hardened by default and as balanced opt-in', () => {
    expect(resolveMeshProfile('hardened').fiberInterleaving).toBe(true);
    expect(resolveMeshProfile('hardened').decoyRatio).toBe(0.35);
    expect(resolveMeshProfile('hardened', { fiberInterleaving: false })).toMatchObject({
      fiberInterleaving: false,
      decoyRatio: 0,
    });
    const balanced = resolveMeshProfile('balanced', { fiberInterleaving: true });
    expect(balanced.fiberInterleaving).toBe(true);
    expect(balanced.decoyRatio).toBe(0);
    expect(
      resolveMeshProfile('balanced', { fiberInterleaving: true, decoyRatio: 0.15 }).decoyRatio,
    ).toBe(0.15);
    expect(
      resolveMeshProfile('balanced', { fiberInterleaving: true, fiberSliceBudget: 64 })
        .fiberSliceBudget,
    ).toBe(64);
  });

  it('allows async hopping on hardened by default and as balanced opt-in', () => {
    expect(resolveMeshProfile('hardened').asyncMeshHopping).toBe(true);
    expect(resolveMeshProfile('hardened').asyncHopBudget).toBe(8);
    expect(
      resolveMeshProfile('balanced', { asyncMeshHopping: true }).asyncHopBudget,
    ).toBe(8);
    expect(
      resolveMeshProfile('hardened', { asyncMeshHopping: false }).asyncHopBudget,
    ).toBe(0);
    expect(
      resolveMeshProfile('balanced', { asyncMeshHopping: true, asyncHopBudget: 3 })
        .asyncHopBudget,
    ).toBe(3);
  });

  it('records the Phase 4 fields in metadata', () => {
    const output = obfuscate(SOURCE, { preset: 'hardened', seed: 1 });
    expect(output.metadata.profile).toEqual(resolveMeshProfile('hardened'));
  });

  it('allows per-call decoding as an opt-in that needs key blinding', () => {
    for (const preset of ['fast', 'balanced', 'hardened'] as const) {
      expect(MESH_PROFILES[preset].perCallDecode).toBe(false);
    }
    expect(
      resolveMeshProfile('balanced', { perCallDecode: true }).perCallDecode,
    ).toBe(true);
    expect(
      resolveMeshProfile('hardened', { perCallDecode: true }).perCallDecode,
    ).toBe(true);
    expect(() =>
      resolveMeshProfile('balanced', { perCallDecode: true, keyBlinding: false }),
    ).toThrow(/keyBlinding/);
    expect(() => resolveMeshProfile('fast', { perCallDecode: true })).toThrow(/fast/);
  });

  it('accepts Phase 4 hardening knobs as opt-ins', () => {
    expect(
      resolveMeshProfile('hardened', { runtimeSynthesis: true }).runtimeSynthesis,
    ).toBe(true);
    expect(
      resolveMeshProfile('balanced', { runtimeSynthesis: true }).runtimeSynthesis,
    ).toBe(true);
    expect(resolveMeshProfile('hardened', { allowPreludeHop: true })).toMatchObject({
      allowPreludeHop: true,
      asyncMeshHopping: true,
    });
    expect(resolveMeshProfile('hardened', { tamperResponse: 'trap' }).tamperResponse).toBe(
      'trap',
    );
    expect(
      resolveMeshProfile('hardened', { tamperResponse: 'degrade' }).tamperResponse,
    ).toBe('degrade');
  });

  it('validates Phase 4 budgets, caps and couplings before the milestone gate', () => {
    expect(() => resolveMeshProfile('hardened', { asyncHopBudget: -1 })).toThrow(/0\.\.8/);
    expect(() => resolveMeshProfile('hardened', { asyncHopBudget: 9 })).toThrow(/0\.\.8/);
    expect(() => resolveMeshProfile('balanced', { asyncHopBudget: 4 })).toThrow(
      /asyncMeshHopping/,
    );
    expect(() =>
      resolveMeshProfile('hardened', { asyncMeshHopping: true, asyncHopBudget: 0 }),
    ).toThrow(/1\.\.8/);
    expect(() => resolveMeshProfile('hardened', { fiberSliceBudget: 0 })).toThrow(
      /positive integer/,
    );
    expect(() => resolveMeshProfile('hardened', { fiberSliceBudget: 1.5 })).toThrow(
      /positive integer/,
    );
    expect(() => resolveMeshProfile('balanced', { fiberSliceBudget: 64 })).toThrow(
      /fiberInterleaving/,
    );
    expect(() =>
      resolveMeshProfile('hardened', { fiberInterleaving: true, decoyRatio: 0.4 }),
    ).toThrow(/0\.35/);
    expect(() =>
      resolveMeshProfile('hardened', { fiberInterleaving: true, decoyRatio: -0.1 }),
    ).toThrow(/0\.35/);
    expect(() =>
      resolveMeshProfile('hardened', { fiberInterleaving: true, decoyRatio: Number.NaN }),
    ).toThrow(/0\.35/);
    expect(() =>
      resolveMeshProfile('balanced', { fiberInterleaving: true, decoyRatio: 0.2 }),
    ).toThrow(/0\.15/);
    expect(() => resolveMeshProfile('balanced', { decoyRatio: 0.1 })).toThrow(
      /fiberInterleaving/,
    );
    expect(() => resolveMeshProfile('balanced', { allowPreludeHop: true })).toThrow(
      /asyncMeshHopping/,
    );
    expect(() =>
      resolveMeshProfile('balanced', { tamperResponse: 'trap' }),
    ).toThrow(/preset "hardened"/);
    expect(() =>
      resolveMeshProfile('hardened', { tamperResponse: 'loud' as never }),
    ).toThrow(/passive/);
  });
});

describe('MeshProfile synthesis (M3.0)', () => {
  it('changes the output when a pass is disabled but stays executable', () => {
    const base = obfuscate(SOURCE, {
      preset: 'balanced',
      mode: 'full',
      packaging: 'literal',
      seed: 2,
    });
    const custom = obfuscate(SOURCE, {
      preset: 'balanced',
      mode: 'full',
      packaging: 'literal',
      seed: 2,
      profile: { pi: false, seal: false, chaos: { enabled: false } },
    });
    expect(custom.code).not.toBe(base.code);
    expect(custom.metadata.profile.pi).toBe(false);
    expect(custom.metadata.profile.seal).toBe(false);
    expect(custom.metadata.profile.chaos.enabled).toBe(false);

    (globalThis as Record<string, unknown>).__profile_out = undefined;
    new Function(custom.code)();
    expect((globalThis as Record<string, unknown>).__profile_out).toBe(28);
  });
});
