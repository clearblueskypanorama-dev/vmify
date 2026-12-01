export type ObfuscatePreset = 'fast' | 'balanced' | 'hardened';

export type CompileMode = 'selective' | 'full';

export interface ObfuscateOptions {
  /** Compilation preset. Default: 'balanced'. */
  preset?: ObfuscatePreset;
  /** Compilation scope: 'selective' ("use vmify" / selector) or 'full' file. Default: 'selective'. */
  mode?: CompileMode;
  /** Deterministic PRNG seed for polymorphic/metamorphic compilation. */
  seed?: number | string;
  /** Source type override. Default: 'module'. */
  sourceType?: 'module' | 'script';
  /** Maximum virtual call stack depth (>= measured native recursion limit; default: 12000). */
  maxCallDepth?: number;
  /** Preserve fn.name and fn.length on native stubs. */
  preserveMetadata?: boolean;
  /** Opt-in: enable cooperative sync fiber interleaving (default: true only in hardened). */
  fiberInterleaving?: boolean;
  /** Opt-in: per-call decode key stored in CallFrame (never shared cache). */
  perCallDecode?: boolean;
  /** Opt-in (non-CSP-safe): runtime synthesis via new Function. Default: false. */
  runtimeSynthesis?: boolean;
  /** Opt-in (hardened only): allow async hop before first original await. Default: false. */
  allowPreludeHop?: boolean;
  /** Opt-in (hardened only): aggressive anti-debug traps. Default: false. */
  aggressiveTrap?: boolean;
  /** Opt-in (hardened only): degrade behavior on tamper detection. Default: false. */
  degradeOnTamper?: boolean;
}

export interface ObfuscateResult {
  code: string;
  metadata: {
    preset: ObfuscatePreset;
    mode: CompileMode;
    seed: number;
    virtualizedFunctions: string[];
  };
}

export const DEFAULT_MAX_CALL_DEPTH = 12_000;
