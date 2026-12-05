import type { ObfuscatePreset } from '../options.js';
import type { StringBlindingMode } from '../pack/blind.js';
import { chaosEngineByName } from '../runtime/chaos/registry.js';
import type { ChaosEngineName, TamperPolicy } from '../runtime/types.js';
import { DEFAULT_CHAOS_BUDGET_BYTES } from './chaos.js';

/**
 * Declarative synthesis profile (`docs/IR.md` §4.16, `D24`).
 *
 * Every field is decided by `synthesizeFromIR` from the restored `ModuleIR`, so
 * the same prepared module can produce different outputs per seed/profile
 * without re-parsing the source. `fast` never reads this table.
 */

export interface MeshChaosProfile {
  readonly enabled: boolean;
  readonly maxHops: 1 | 3;
  readonly engines: readonly ChaosEngineName[];
  /** Cold-boundary `Int32` op hijack + value re-encoding (`M3.2`). */
  readonly boundaryEntanglement: boolean;
  readonly budgetBytes: number;
}

/** Tamper response tier (`docs/adr/0008-phase4-async-fiber-and-opt-in-hardening.md`, `D37`); `passive` is the default. */
export type TamperResponse = TamperPolicy;

export interface MeshProfile {
  readonly engines: boolean;
  /**
   * Upper bound for the adaptive engine pool (`V2-8b-3b`). `fast` fixes 1,
   * `balanced` fixes 4, `hardened` defaults to 6 and accepts 1..16.
   */
  readonly maxEngines: number;
  readonly pi: boolean;
  readonly integrity: boolean;
  readonly seal: boolean;
  /**
   * Replace hookable built-ins on the security core with primitive/bitwise
   * equivalents and drop `map-queue` from the chaos pool (`V2-8a`).
   */
  readonly zeroIntrinsicCore: boolean;
  /** Capture JS semantic intrinsics through `uncurryThis` (`V2-8a`). */
  readonly captureIntrinsics: boolean;
  /** Per-engine dispatcher shape (`V2-8a`); `polymorphic` mixes cold topologies. */
  readonly dispatcherTopology: 'flat' | 'polymorphic';
  /** Shuffle non-hot node engines to hide archetype roles (`V2-8a`). */
  readonly roleBlindMixing: boolean;
  /** Thermal mixed partition with seeded multi-hot engines (`V2-8b-3a`). */
  readonly thermalPartition: boolean;
  readonly isaPermutation: boolean;
  /** Per-opcode operand word permutation (`V2-8b-1`); engine independent. */
  readonly operandPermutation: boolean;
  readonly keyBlinding: boolean;
  readonly keyBlindingMode: StringBlindingMode;
  readonly chaos: MeshChaosProfile;
  readonly dynamicSuperops: boolean;
  /** Cold semantic superop templates (`V2-8b-2`); requires `dynamicSuperops`. */
  readonly coldSuperops: boolean;
  readonly handlerMba: boolean;
  readonly mergedHandlers: boolean;
  /** Post-`await` mesh-boundary handoff for async calls (`M4.2`). */
  readonly asyncMeshHopping: boolean;
  /** Handoffs allowed per call (`M4.2`); `0` keeps hopping off. */
  readonly asyncHopBudget: number;
  /** Sync cooperative fiber interleaving with decoys (`M4.3`). */
  readonly fiberInterleaving: boolean;
  /** VM instructions executed per fiber slice (`M4.3`). */
  readonly fiberSliceBudget: number;
  /** Decoy share of executed fiber steps (`M4.3`): hardened `0.35`, balanced opt-in `0.15`. */
  readonly decoyRatio: number;
  /** Per-call key/LUT decode (`M4.4`, opt-in). */
  readonly perCallDecode: boolean;
  /**
   * Palette-index string records in packed output (`V2-8c`). Requires
   * `zeroIntrinsicCore`; the decoder resolves indices without
   * `String.fromCharCode`.
   */
  readonly constRecord: boolean;
  /** 2-lane chaos key output (`V2-8c`); hardened only. */
  readonly entangledCanopy: boolean;
  /** Mask cold-node opcodes with the chaos-derived root key (`V2-8c`). */
  readonly rollingFetch: boolean;
  /** Encode eligible hot-node Int32 slots at chaos boundaries (`V2-8d`). */
  readonly hotLoopDomainEncode: boolean;
  /**
   * Two-tier reversible fiber decoys (`V2-8e`). Tier 1 masks/swaps a quiescent
   * hot-node slot; Tier 2 leases and masks a cold-node slot with read/write
   * interceptors.
   */
  readonly reversibleFiberDecoys: boolean;
  /** Lv.2 `new Function` handler synthesis (`M4.5`, opt-in, CSP excluded). */
  readonly runtimeSynthesis: boolean;
  /** Permit an async hop before the first `await` (`M4.5`, opt-in). */
  readonly allowPreludeHop: boolean;
  /** Detection response tier (`M4.5`); `passive` by default. */
  readonly tamperResponse: TamperResponse;
}

export type MeshProfileOverride = Omit<Partial<MeshProfile>, 'chaos'> & {
  readonly chaos?: Partial<MeshChaosProfile>;
};

/** Async mesh hopping caps from `ADR-0008` `D33`. */
export const DEFAULT_ASYNC_HOP_BUDGET = 8;
export const MAX_ASYNC_HOP_BUDGET = 8;
/** Fiber slice size fixed for `M4.3`; small enough to interleave, large enough to amortize. */
export const DEFAULT_FIBER_SLICE_BUDGET = 128;
/** Decoy step share caps from `ADR-0004` / `ADR-0008` `D32`. */
export const HARDENED_DECOY_RATIO = 0.35;
export const BALANCED_DECOY_RATIO = 0.15;
/** Adaptive engine pool bounds (`V2-8b-3b`). */
export const DEFAULT_MAX_ENGINES = 6;
export const MAX_ENGINE_COUNT = 16;

const BALANCED_ENGINES: readonly ChaosEngineName[] = [
  'braid',
  'map-queue',
  'combinator-spine',
];
// Hardened pool; `invertible-dag` supplies cold-boundary entanglement.
const HARDENED_ENGINES: readonly ChaosEngineName[] = [
  'braid',
  'map-queue',
  'gen-ping-pong',
  'combinator-spine',
  'invertible-dag',
];

export const MESH_PROFILES: Readonly<Record<ObfuscatePreset, MeshProfile>> = {
  fast: {
    engines: false,
    maxEngines: 1,
    pi: false,
    integrity: false,
    seal: false,
    zeroIntrinsicCore: false,
    captureIntrinsics: false,
    dispatcherTopology: 'flat',
    roleBlindMixing: false,
    thermalPartition: false,
    isaPermutation: false,
    operandPermutation: false,
    keyBlinding: false,
    keyBlindingMode: 'utf16',
    chaos: {
      enabled: false,
      maxHops: 1,
      engines: [],
      boundaryEntanglement: false,
      budgetBytes: DEFAULT_CHAOS_BUDGET_BYTES,
    },
    dynamicSuperops: false,
    coldSuperops: false,
    handlerMba: false,
    mergedHandlers: false,
    asyncMeshHopping: false,
    asyncHopBudget: 0,
    fiberInterleaving: false,
    fiberSliceBudget: DEFAULT_FIBER_SLICE_BUDGET,
    decoyRatio: 0,
    perCallDecode: false,
    constRecord: false,
    entangledCanopy: false,
    rollingFetch: false,
    hotLoopDomainEncode: false,
    reversibleFiberDecoys: false,
    runtimeSynthesis: false,
    allowPreludeHop: false,
    tamperResponse: 'passive',
  },
  balanced: {
    engines: true,
    maxEngines: 4,
    pi: true,
    integrity: true,
    seal: true,
    zeroIntrinsicCore: false,
    captureIntrinsics: true,
    dispatcherTopology: 'flat',
    roleBlindMixing: false,
    thermalPartition: false,
    isaPermutation: true,
    operandPermutation: false,
    keyBlinding: true,
    keyBlindingMode: 'utf16',
    chaos: {
      enabled: true,
      maxHops: 1,
      engines: BALANCED_ENGINES,
      boundaryEntanglement: false,
      budgetBytes: DEFAULT_CHAOS_BUDGET_BYTES,
    },
    dynamicSuperops: true,
    coldSuperops: false,
    handlerMba: false,
    mergedHandlers: false,
    asyncMeshHopping: false,
    asyncHopBudget: 0,
    fiberInterleaving: false,
    fiberSliceBudget: DEFAULT_FIBER_SLICE_BUDGET,
    decoyRatio: 0,
    perCallDecode: false,
    constRecord: false,
    entangledCanopy: false,
    rollingFetch: false,
    hotLoopDomainEncode: false,
    reversibleFiberDecoys: false,
    runtimeSynthesis: false,
    allowPreludeHop: false,
    tamperResponse: 'passive',
  },
  hardened: {
    engines: true,
    maxEngines: DEFAULT_MAX_ENGINES,
    pi: true,
    integrity: true,
    seal: true,
    zeroIntrinsicCore: true,
    captureIntrinsics: true,
    dispatcherTopology: 'polymorphic',
    roleBlindMixing: true,
    thermalPartition: true,
    isaPermutation: true,
    operandPermutation: true,
    keyBlinding: true,
    keyBlindingMode: 'utf16',
    chaos: {
      enabled: true,
      maxHops: 3,
      engines: HARDENED_ENGINES,
      boundaryEntanglement: true,
      budgetBytes: DEFAULT_CHAOS_BUDGET_BYTES,
    },
    dynamicSuperops: true,
    coldSuperops: true,
    handlerMba: true,
    mergedHandlers: true,
    asyncMeshHopping: true,
    asyncHopBudget: DEFAULT_ASYNC_HOP_BUDGET,
    fiberInterleaving: true,
    fiberSliceBudget: DEFAULT_FIBER_SLICE_BUDGET,
    decoyRatio: HARDENED_DECOY_RATIO,
    perCallDecode: false,
    constRecord: true,
    entangledCanopy: true,
    rollingFetch: true,
    hotLoopDomainEncode: true,
    reversibleFiberDecoys: true,
    runtimeSynthesis: false,
    allowPreludeHop: false,
    tamperResponse: 'degrade',
  },
};

const BOOLEAN_FIELDS = [
  'engines',
  'pi',
  'integrity',
  'seal',
  'zeroIntrinsicCore',
  'captureIntrinsics',
  'roleBlindMixing',
  'thermalPartition',
  'isaPermutation',
  'operandPermutation',
  'keyBlinding',
  'dynamicSuperops',
  'coldSuperops',
  'handlerMba',
  'mergedHandlers',
  'asyncMeshHopping',
  'fiberInterleaving',
  'perCallDecode',
  'constRecord',
  'entangledCanopy',
  'rollingFetch',
  'hotLoopDomainEncode',
  'reversibleFiberDecoys',
  'runtimeSynthesis',
  'allowPreludeHop',
] as const;

export function resolveMeshProfile(
  preset: ObfuscatePreset,
  override?: MeshProfileOverride,
): MeshProfile {
  if (preset === 'fast') {
    if (override !== undefined) {
      throw new RangeError('profile overrides are not supported with preset "fast"');
    }
    return applyZeroIntrinsicPolicy(copyProfile(MESH_PROFILES.fast));
  }
  const profile = applyZeroIntrinsicPolicy(mergeProfile(MESH_PROFILES[preset], override));
  validateProfile(profile, preset);
  return profile;
}

/**
 * `zeroIntrinsicCore` replaces `Map`-based chaos queues with index/bitwise
 * engines, so the pool drops `map-queue` (`V2-8a`).
 */
function applyZeroIntrinsicPolicy(profile: MeshProfile): MeshProfile {
  if (!profile.zeroIntrinsicCore) return profile;
  const engines = profile.chaos.engines.filter((name) => name !== 'map-queue');
  if (engines.length === profile.chaos.engines.length) return profile;
  return { ...profile, chaos: { ...profile.chaos, engines } };
}

function copyProfile(profile: MeshProfile): MeshProfile {
  return { ...profile, chaos: { ...profile.chaos, engines: [...profile.chaos.engines] } };
}

function mergeProfile(base: MeshProfile, override: MeshProfileOverride | undefined): MeshProfile {
  if (override === undefined) return copyProfile(base);
  const { chaos, keyBlindingMode, ...rest } = override;
  const merged: {
    -readonly [K in Exclude<keyof MeshProfile, 'chaos'>]: MeshProfile[K];
  } = {
    engines: base.engines,
    maxEngines: rest.maxEngines ?? base.maxEngines,
    pi: base.pi,
    integrity: base.integrity,
    seal: base.seal,
    zeroIntrinsicCore: base.zeroIntrinsicCore,
    captureIntrinsics: base.captureIntrinsics,
    dispatcherTopology: rest.dispatcherTopology ?? base.dispatcherTopology,
    roleBlindMixing: base.roleBlindMixing,
    thermalPartition: base.thermalPartition,
    isaPermutation: base.isaPermutation,
    operandPermutation: base.operandPermutation,
    keyBlinding: base.keyBlinding,
    keyBlindingMode: keyBlindingMode ?? base.keyBlindingMode,
    dynamicSuperops: base.dynamicSuperops,
    coldSuperops: base.coldSuperops,
    handlerMba: base.handlerMba,
    mergedHandlers: base.mergedHandlers,
    asyncMeshHopping: base.asyncMeshHopping,
    asyncHopBudget: base.asyncHopBudget,
    fiberInterleaving: base.fiberInterleaving,
    fiberSliceBudget: base.fiberSliceBudget,
    decoyRatio: base.decoyRatio,
    perCallDecode: base.perCallDecode,
    constRecord: base.constRecord,
    entangledCanopy: base.entangledCanopy,
    rollingFetch: base.rollingFetch,
    hotLoopDomainEncode: base.hotLoopDomainEncode,
    reversibleFiberDecoys: base.reversibleFiberDecoys,
    runtimeSynthesis: base.runtimeSynthesis,
    allowPreludeHop: base.allowPreludeHop,
    tamperResponse: base.tamperResponse,
  };
  for (const key of BOOLEAN_FIELDS) {
    const value = rest[key];
    if (value !== undefined) merged[key] = value;
  }
  if (rest.asyncHopBudget !== undefined) {
    merged.asyncHopBudget = rest.asyncHopBudget;
  } else if (!merged.asyncMeshHopping) {
    merged.asyncHopBudget = 0;
  } else if (merged.asyncHopBudget === 0) {
    merged.asyncHopBudget = DEFAULT_ASYNC_HOP_BUDGET;
  }
  if (rest.fiberSliceBudget !== undefined) merged.fiberSliceBudget = rest.fiberSliceBudget;
  if (rest.decoyRatio !== undefined) merged.decoyRatio = rest.decoyRatio;
  else if (!merged.fiberInterleaving) merged.decoyRatio = 0;
  if (rest.reversibleFiberDecoys === undefined && !merged.fiberInterleaving) {
    merged.reversibleFiberDecoys = false;
  }
  if (rest.tamperResponse !== undefined) merged.tamperResponse = rest.tamperResponse;
  return {
    ...merged,
    chaos: {
      enabled: chaos?.enabled ?? base.chaos.enabled,
      maxHops: chaos?.maxHops ?? base.chaos.maxHops,
      engines: [...(chaos?.engines ?? base.chaos.engines)],
      boundaryEntanglement:
        chaos?.boundaryEntanglement ?? base.chaos.boundaryEntanglement,
      budgetBytes: chaos?.budgetBytes ?? base.chaos.budgetBytes,
    },
  };
}

function validateProfile(profile: MeshProfile, preset: ObfuscatePreset): void {
  for (const field of BOOLEAN_FIELDS) {
    if (typeof profile[field] !== 'boolean') {
      throw new RangeError(`profile.${field} must be a boolean`);
    }
  }
  if (
    !Number.isInteger(profile.maxEngines) ||
    profile.maxEngines < 1 ||
    profile.maxEngines > MAX_ENGINE_COUNT
  ) {
    throw new RangeError(
      `profile.maxEngines must be an integer in 1..${String(MAX_ENGINE_COUNT)}`,
    );
  }
  if (preset !== 'hardened' && profile.maxEngines !== MESH_PROFILES[preset].maxEngines) {
    throw new RangeError(
      `profile.maxEngines is fixed at ${String(MESH_PROFILES[preset].maxEngines)} for preset "${preset}"`,
    );
  }
  if (profile.seal && !profile.integrity) {
    throw new RangeError('profile.seal: true requires profile.integrity: true');
  }
  if (profile.thermalPartition && !profile.engines) {
    throw new RangeError('profile.thermalPartition: true requires profile.engines: true');
  }
  if (profile.isaPermutation && !profile.engines) {
    throw new RangeError('profile.isaPermutation: true requires profile.engines: true');
  }
  if (profile.operandPermutation && !profile.isaPermutation) {
    throw new RangeError(
      'profile.operandPermutation: true requires profile.isaPermutation: true',
    );
  }
  if (!profile.engines && profile.maxEngines !== 1) {
    throw new RangeError('profile.maxEngines must be 1 when profile.engines is false');
  }
  if (profile.coldSuperops && !profile.dynamicSuperops) {
    throw new RangeError('profile.coldSuperops: true requires profile.dynamicSuperops: true');
  }
  if (profile.keyBlindingMode !== 'utf16' && profile.keyBlindingMode !== 'wtf8') {
    throw new RangeError('profile.keyBlindingMode must be "utf16" or "wtf8"');
  }
  if (profile.dispatcherTopology !== 'flat' && profile.dispatcherTopology !== 'polymorphic') {
    throw new RangeError('profile.dispatcherTopology must be "flat" or "polymorphic"');
  }
  if (profile.roleBlindMixing && preset !== 'hardened') {
    throw new RangeError('profile.roleBlindMixing: true requires preset "hardened"');
  }
  if (profile.perCallDecode && !profile.keyBlinding) {
    throw new RangeError('profile.perCallDecode: true requires profile.keyBlinding: true');
  }
  if (profile.constRecord) {
    if (preset !== 'hardened') {
      throw new RangeError('profile.constRecord: true requires preset "hardened"');
    }
    if (!profile.zeroIntrinsicCore) {
      throw new RangeError('profile.constRecord: true requires profile.zeroIntrinsicCore: true');
    }
    if (!profile.keyBlinding) {
      throw new RangeError('profile.constRecord: true requires profile.keyBlinding: true');
    }
  }
  if (profile.entangledCanopy && preset !== 'hardened') {
    throw new RangeError('profile.entangledCanopy: true requires preset "hardened"');
  }
  if (profile.rollingFetch) {
    if (preset !== 'hardened') {
      throw new RangeError('profile.rollingFetch: true requires preset "hardened"');
    }
    if (!profile.chaos.enabled) {
      throw new RangeError('profile.rollingFetch: true requires profile.chaos.enabled: true');
    }
    if (!profile.seal) {
      throw new RangeError('profile.rollingFetch: true requires profile.seal: true');
    }
    if (!profile.entangledCanopy) {
      throw new RangeError('profile.rollingFetch: true requires profile.entangledCanopy: true');
    }
    if (!profile.constRecord) {
      throw new RangeError('profile.rollingFetch: true requires profile.constRecord: true');
    }
  }
  if (profile.hotLoopDomainEncode) {
    if (preset !== 'hardened') {
      throw new RangeError('profile.hotLoopDomainEncode: true requires preset "hardened"');
    }
    if (!profile.chaos.enabled || !profile.chaos.boundaryEntanglement) {
      throw new RangeError(
        'profile.hotLoopDomainEncode: true requires profile.chaos.boundaryEntanglement: true',
      );
    }
  }
  if (profile.reversibleFiberDecoys) {
    if (!profile.fiberInterleaving) {
      throw new RangeError(
        'profile.reversibleFiberDecoys: true requires profile.fiberInterleaving: true',
      );
    }
  }
  if (
    (profile.handlerMba || profile.mergedHandlers || profile.operandPermutation) &&
    preset !== 'hardened'
  ) {
    throw new RangeError(
      'profile.handlerMba/mergedHandlers/operandPermutation: true requires preset "hardened"',
    );
  }
  if (
    !Number.isInteger(profile.asyncHopBudget) ||
    profile.asyncHopBudget < 0 ||
    profile.asyncHopBudget > MAX_ASYNC_HOP_BUDGET
  ) {
    throw new RangeError(
      `profile.asyncHopBudget must be an integer in 0..${String(MAX_ASYNC_HOP_BUDGET)}`,
    );
  }
  if (profile.asyncHopBudget > 0 && !profile.asyncMeshHopping) {
    throw new RangeError('profile.asyncHopBudget > 0 requires profile.asyncMeshHopping: true');
  }
  if (profile.asyncMeshHopping && profile.asyncHopBudget === 0) {
    throw new RangeError(
      `profile.asyncMeshHopping: true requires profile.asyncHopBudget in 1..${String(MAX_ASYNC_HOP_BUDGET)}`,
    );
  }
  if (!Number.isInteger(profile.fiberSliceBudget) || profile.fiberSliceBudget < 1) {
    throw new RangeError('profile.fiberSliceBudget must be a positive integer');
  }
  if (profile.fiberSliceBudget !== DEFAULT_FIBER_SLICE_BUDGET && !profile.fiberInterleaving) {
    throw new RangeError(
      'profile.fiberSliceBudget override requires profile.fiberInterleaving: true',
    );
  }
  if (
    typeof profile.decoyRatio !== 'number' ||
    !Number.isFinite(profile.decoyRatio) ||
    profile.decoyRatio < 0 ||
    profile.decoyRatio > HARDENED_DECOY_RATIO
  ) {
    throw new RangeError(
      `profile.decoyRatio must be within 0..${String(HARDENED_DECOY_RATIO)}`,
    );
  }
  if (profile.decoyRatio > 0 && !profile.fiberInterleaving) {
    throw new RangeError('profile.decoyRatio > 0 requires profile.fiberInterleaving: true');
  }
  if (preset !== 'hardened' && profile.decoyRatio > BALANCED_DECOY_RATIO) {
    throw new RangeError(
      `profile.decoyRatio must be <= ${String(BALANCED_DECOY_RATIO)} outside preset "hardened"`,
    );
  }
  if (
    profile.tamperResponse !== 'passive' &&
    profile.tamperResponse !== 'degrade' &&
    profile.tamperResponse !== 'trap'
  ) {
    throw new RangeError('profile.tamperResponse must be "passive", "degrade" or "trap"');
  }
  if (profile.tamperResponse !== 'passive' && preset !== 'hardened') {
    throw new RangeError('profile.tamperResponse: "degrade"|"trap" requires preset "hardened"');
  }
  if (profile.allowPreludeHop && !profile.asyncMeshHopping) {
    throw new RangeError(
      'profile.allowPreludeHop: true requires profile.asyncMeshHopping: true',
    );
  }

  const chaos = profile.chaos;
  if (typeof chaos.enabled !== 'boolean') {
    throw new RangeError('profile.chaos.enabled must be a boolean');
  }
  if (typeof chaos.boundaryEntanglement !== 'boolean') {
    throw new RangeError('profile.chaos.boundaryEntanglement must be a boolean');
  }
  if (chaos.boundaryEntanglement) {
    if (preset !== 'hardened') {
      throw new RangeError(
        'profile.chaos.boundaryEntanglement: true requires preset "hardened"',
      );
    }
    if (!chaos.engines.includes('invertible-dag')) {
      throw new RangeError(
        'profile.chaos.boundaryEntanglement: true requires the "invertible-dag" engine',
      );
    }
  }
  if (chaos.maxHops !== 1 && chaos.maxHops !== 3) {
    throw new RangeError('profile.chaos.maxHops must be 1 or 3');
  }
  if (!Number.isInteger(chaos.budgetBytes) || chaos.budgetBytes < 1) {
    throw new RangeError('profile.chaos.budgetBytes must be a positive integer');
  }
  for (const name of chaos.engines) {
    if (chaosEngineByName(name) === undefined) {
      throw new RangeError(`chaos engine "${name}" is not available`);
    }
  }
  if (chaos.enabled && chaos.engines.length === 0) {
    throw new RangeError('profile.chaos.enabled requires a non-empty engine list');
  }
}
