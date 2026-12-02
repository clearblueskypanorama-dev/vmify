export type ObfuscatePreset = 'fast' | 'balanced' | 'hardened';

export type CompileMode = 'selective' | 'full';

/** Bytecode representation embedded in the emitted runtime. */
export type Packaging = 'literal' | 'packed';

export interface ObfuscateOptions {
  /**
   * Compilation preset. Default: 'balanced'.
   *
   * Until Phase 2 wires presets to engines, every preset compiles the same
   * single-node runtime. `fast` embeds literal bytecode, `balanced` and
   * `hardened` pack it; `hardened` additionally defaults `preserveMetadata`
   * to `false`.
   */
  preset?: ObfuscatePreset;
  /** Compilation scope: 'selective' ("use vmify" / selector) or 'full' file. Default: 'selective'. */
  mode?: CompileMode;
  /** Deterministic PRNG seed. Drives the packer key; mutation passes are not wired yet. */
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
  /** Preserve fn.name and fn.length on native stubs. */
  preserveMetadata?: boolean;
  /** Not implemented yet; passing `true` throws. */
  fiberInterleaving?: boolean;
  /** Not implemented yet; passing `true` throws. */
  perCallDecode?: boolean;
  /** Not implemented yet; passing `true` throws. */
  runtimeSynthesis?: boolean;
  /** Not implemented yet; passing `true` throws. */
  allowPreludeHop?: boolean;
  /** Not implemented yet; passing `true` throws. */
  aggressiveTrap?: boolean;
  /** Not implemented yet; passing `true` throws. */
  degradeOnTamper?: boolean;
}

/** Options that are declared but not wired. Enabling one must not be silent. */
const UNIMPLEMENTED_OPTIONS = [
  'fiberInterleaving',
  'perCallDecode',
  'runtimeSynthesis',
  'allowPreludeHop',
  'aggressiveTrap',
  'degradeOnTamper',
] as const satisfies readonly (keyof ObfuscateOptions)[];

/**
 * Rejects hardening knobs the compiler does not implement yet. Silently
 * ignoring one would let a caller believe protection is active.
 */
export function assertSupportedOptions(options: ObfuscateOptions): void {
  const requested = UNIMPLEMENTED_OPTIONS.filter((name) => options[name] === true);
  if (requested.length === 0) return;
  const list = requested.map((name) => `"${name}"`).join(', ');
  throw new Error(
    `vmify: ${list} ${requested.length === 1 ? 'is' : 'are'} not implemented yet; remove the option until its milestone lands`,
  );
}

export interface ObfuscateResult {
  code: string;
  metadata: {
    preset: ObfuscatePreset;
    mode: CompileMode;
    seed: number;
    packaging: Packaging;
    virtualizedFunctions: string[];
  };
}

export const DEFAULT_MAX_CALL_DEPTH = 12_000;
