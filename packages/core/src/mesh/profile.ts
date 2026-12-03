import type { ObfuscatePreset } from '../options.js';
import type { StringBlindingMode } from '../pack/blind.js';
import { chaosEngineByName } from '../runtime/chaos/registry.js';
import type { ChaosEngineName } from '../runtime/types.js';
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

export interface MeshProfile {
  readonly engines: boolean;
  readonly pi: boolean;
  readonly integrity: boolean;
  readonly seal: boolean;
  readonly isaPermutation: boolean;
  readonly keyBlinding: boolean;
  readonly keyBlindingMode: StringBlindingMode;
  readonly chaos: MeshChaosProfile;
  readonly dynamicSuperops: boolean;
  readonly handlerMba: boolean;
  readonly mergedHandlers: boolean;
}

export type MeshProfileOverride = Omit<Partial<MeshProfile>, 'chaos'> & {
  readonly chaos?: Partial<MeshChaosProfile>;
};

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
    pi: false,
    integrity: false,
    seal: false,
    isaPermutation: false,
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
    handlerMba: false,
    mergedHandlers: false,
  },
  balanced: {
    engines: true,
    pi: true,
    integrity: true,
    seal: true,
    isaPermutation: true,
    keyBlinding: true,
    keyBlindingMode: 'utf16',
    chaos: {
      enabled: true,
      maxHops: 1,
      engines: BALANCED_ENGINES,
      boundaryEntanglement: false,
      budgetBytes: DEFAULT_CHAOS_BUDGET_BYTES,
    },
    dynamicSuperops: false,
    handlerMba: false,
    mergedHandlers: false,
  },
  hardened: {
    engines: true,
    pi: true,
    integrity: true,
    seal: true,
    isaPermutation: true,
    keyBlinding: true,
    keyBlindingMode: 'utf16',
    chaos: {
      enabled: true,
      maxHops: 3,
      engines: HARDENED_ENGINES,
      boundaryEntanglement: true,
      budgetBytes: DEFAULT_CHAOS_BUDGET_BYTES,
    },
    dynamicSuperops: false,
    handlerMba: false,
    mergedHandlers: false,
  },
};

const BOOLEAN_FIELDS = [
  'engines',
  'pi',
  'integrity',
  'seal',
  'isaPermutation',
  'keyBlinding',
  'dynamicSuperops',
  'handlerMba',
  'mergedHandlers',
] as const;

/** Knobs that exist in the profile contract but land in a later milestone. */
const MILESTONE_FIELDS: readonly (readonly [keyof MeshProfile, string])[] = [
  ['dynamicSuperops', 'M3.3'],
  ['handlerMba', 'M3.3'],
  ['mergedHandlers', 'M3.3'],
];

export function resolveMeshProfile(
  preset: ObfuscatePreset,
  override?: MeshProfileOverride,
): MeshProfile {
  if (preset === 'fast') {
    if (override !== undefined) {
      throw new RangeError('profile overrides are not supported with preset "fast"');
    }
    return copyProfile(MESH_PROFILES.fast);
  }
  const profile = mergeProfile(MESH_PROFILES[preset], override);
  validateProfile(profile, preset);
  return profile;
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
    pi: base.pi,
    integrity: base.integrity,
    seal: base.seal,
    isaPermutation: base.isaPermutation,
    keyBlinding: base.keyBlinding,
    keyBlindingMode: keyBlindingMode ?? base.keyBlindingMode,
    dynamicSuperops: base.dynamicSuperops,
    handlerMba: base.handlerMba,
    mergedHandlers: base.mergedHandlers,
  };
  for (const key of BOOLEAN_FIELDS) {
    const value = rest[key];
    if (value !== undefined) merged[key] = value;
  }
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
  if (profile.seal && !profile.integrity) {
    throw new RangeError('profile.seal: true requires profile.integrity: true');
  }
  if (profile.isaPermutation && !profile.engines) {
    throw new RangeError('profile.isaPermutation: true requires profile.engines: true');
  }
  if (profile.keyBlindingMode !== 'utf16' && profile.keyBlindingMode !== 'wtf8') {
    throw new RangeError('profile.keyBlindingMode must be "utf16" or "wtf8"');
  }
  for (const [field, milestone] of MILESTONE_FIELDS) {
    if (profile[field] === true) {
      throw new RangeError(`profile.${field}: true is not implemented until ${milestone}`);
    }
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
      throw new RangeError(
        `chaos engine "${name}" is not available (M3.2 adds combinator-spine and invertible-dag)`,
      );
    }
  }
  if (chaos.enabled && chaos.engines.length === 0) {
    throw new RangeError('profile.chaos.enabled requires a non-empty engine list');
  }
}
