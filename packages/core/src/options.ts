import type { MeshProfile, MeshProfileOverride } from './mesh/profile.js';

export type ObfuscatePreset = 'fast' | 'balanced' | 'hardened';

export type CompileMode = 'selective' | 'full';

/** Bytecode representation embedded in the emitted runtime. */
export type Packaging = 'literal' | 'packed';

export interface ObfuscateOptions {
  /**
   * Compilation preset. Default: 'balanced'.
   *
   * `fast` keeps the Phase 1 unified register engine and literal bytecode.
   * `balanced`/`hardened` compile the M2.2 mesh: archetype nodes, per-node
   * engines, `π_k` slot permutations and the `INV-C1` digest chain. `hardened`
   * additionally defaults `preserveMetadata` to `false` and allows more nodes.
   */
  preset?: ObfuscatePreset;
  /** Compilation scope: 'selective' ("use vmify" / selector) or 'full' file. Default: 'selective'. */
  mode?: CompileMode;
  /** Deterministic PRNG seed driving synthesis, permutation, chaos and packer streams. */
  seed?: number | string;
  /** Source type override. Default: 'module'. */
  sourceType?: 'module' | 'script';
  /**
   * Bytecode packaging. `literal` keeps the function table as JS objects;
   * `packed` uses Varint/LZSS/XOR/Base64 and a synchronous decoder.
   * Default: `fast` -> literal, `balanced`/`hardened` -> packed.
   */
  packaging?: Packaging;
  /** Maximum virtual call stack depth (>= measured native recursion limit; default: 12000). */
  maxCallDepth?: number;
  /**
   * Upper bound on logical mesh nodes. `fast` allows 1..2 (and stays on the
   * unified engine), `balanced` 1..16 (default 3), `hardened` 1..32 (default 4).
   */
  nodeCount?: number;
  /** Preserve fn.name and fn.length on native stubs. */
  preserveMetadata?: boolean;
  /**
   * Declarative synthesis override on top of the preset profile (`M3.0`).
   * Rejected for `preset: 'fast'`, and `seal: true` requires `integrity: true`.
   */
  profile?: MeshProfileOverride;
  /**
   * Sync cooperative fiber interleaving with decoys (`M4.3`, `D32`).
   * Compatibility alias for `profile.fiberInterleaving`; conflicts are rejected.
   */
  fiberInterleaving?: boolean;
  /**
   * Per-call key/LUT decode (`M4.4`, `D34`, opt-in only).
   * Compatibility alias for `profile.perCallDecode`; conflicts are rejected.
   */
  perCallDecode?: boolean;
  /** Lv.2 `new Function` handler synthesis (`M4.5`, `D36`, opt-in). Not wired yet. */
  runtimeSynthesis?: boolean;
  /** Allow an async hop before the first `await` (`M4.5`, `D37`, opt-in). Not wired yet. */
  allowPreludeHop?: boolean;
  /** Trap response on tamper (`M4.5`, `D37`, opt-in). Not wired yet. */
  aggressiveTrap?: boolean;
  /** Silent result degradation on tamper (`M4.5`, `D37`, opt-in). Not wired yet. */
  degradeOnTamper?: boolean;
}

/** Options that are declared but not wired. Enabling one must not be silent. */
const UNIMPLEMENTED_OPTIONS = [
  'runtimeSynthesis',
  'allowPreludeHop',
  'aggressiveTrap',
  'degradeOnTamper',
] as const satisfies readonly (keyof ObfuscateOptions)[];

/**
 * Rejects hardening knobs the compiler does not implement yet. Silently
 * ignoring one would let a caller believe protection is active.
 *
 * Phase 4 (`ADR-0008`, `M4.0`) keeps these rejected until their milestone
 * wires behavior: `runtimeSynthesis`/`allowPreludeHop`/`aggressiveTrap`/
 * `degradeOnTamper` `M4.5`.
 */
const PROFILE_BOOLEAN_ALIASES = [
  'fiberInterleaving',
  'perCallDecode',
  'runtimeSynthesis',
  'allowPreludeHop',
] as const;

export function assertSupportedOptions(options: ObfuscateOptions): void {
  if (options.aggressiveTrap === true && options.degradeOnTamper === true) {
    throw new Error(
      'vmify: "aggressiveTrap" and "degradeOnTamper" are mutually exclusive; pick one response tier',
    );
  }
  const profile = options.profile;
  if (profile !== undefined) {
    for (const name of PROFILE_BOOLEAN_ALIASES) {
      if (options[name] !== undefined && profile[name] !== undefined && options[name] !== profile[name]) {
        throw new RangeError(
          `vmify: "${name}" conflicts with profile.${name}; specify one consistent value`,
        );
      }
    }
    const tamper = profile.tamperResponse;
    if (tamper !== undefined) {
      if (options.aggressiveTrap === true && tamper !== 'trap') {
        throw new RangeError(
          `vmify: "aggressiveTrap" conflicts with profile.tamperResponse "${tamper}"`,
        );
      }
      if (options.degradeOnTamper === true && tamper !== 'degrade') {
        throw new RangeError(
          `vmify: "degradeOnTamper" conflicts with profile.tamperResponse "${tamper}"`,
        );
      }
      if (options.aggressiveTrap === false && tamper === 'trap') {
        throw new RangeError(
          'vmify: "aggressiveTrap: false" conflicts with profile.tamperResponse "trap"',
        );
      }
      if (options.degradeOnTamper === false && tamper === 'degrade') {
        throw new RangeError(
          'vmify: "degradeOnTamper: false" conflicts with profile.tamperResponse "degrade"',
        );
      }
    }
  }
  const requested = UNIMPLEMENTED_OPTIONS.filter((name) => options[name] === true);
  if (requested.length === 0) return;
  const list = requested.map((name) => `"${name}"`).join(', ');
  throw new Error(
    `vmify: ${list} ${requested.length === 1 ? 'is' : 'are'} not implemented yet; remove the option until its milestone lands`,
  );
}

/**
 * Normalizes top-level compatibility aliases into the `profile` override
 * (`D37`). Conflicts were rejected by `assertSupportedOptions` already.
 * `fast` never receives a profile override; `fiberInterleaving: false` is a
 * no-op there rather than an error.
 */
export function profileOverrideOf(
  options: ObfuscateOptions,
  preset: ObfuscatePreset,
): MeshProfileOverride | undefined {
  const fiber = options.fiberInterleaving;
  const perCall = options.perCallDecode;
  const fiberActive = fiber !== undefined && !(preset === 'fast' && fiber === false);
  const perCallActive = perCall !== undefined && !(preset === 'fast' && perCall === false);
  if (!fiberActive && !perCallActive) return options.profile;
  return {
    ...(options.profile ?? {}),
    ...(fiberActive ? { fiberInterleaving: fiber! } : {}),
    ...(perCallActive ? { perCallDecode: perCall! } : {}),
  };
}

export interface ObfuscateResult {
  code: string;
  metadata: {
    preset: ObfuscatePreset;
    mode: CompileMode;
    seed: number;
    packaging: Packaging;
    virtualizedFunctions: string[];
    /** Fully merged profile that produced this output (`M3.0`). */
    profile: MeshProfile;
  };
}

export const DEFAULT_MAX_CALL_DEPTH = 12_000;
