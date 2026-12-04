import { assertSupportedOptions, type ObfuscateOptions, type ObfuscateResult } from './options.js';
import { prepareIR, synthesizeFromIR } from './prepared.js';

export * from './options.js';
export * from './ir/index.js';
export * as arch from './arch/register/index.js';
export * as isa from './isa/index.js';
export * from './backends/index.js';
export * as frontend from './frontend/index.js';
export * as graph from './graph/index.js';
export * as mesh from './mesh/index.js';
export * as mutation from './mutation/index.js';
export * as pack from './pack/index.js';
export * as pipeline from './pipeline/index.js';
export * as runtime from './runtime/index.js';

export { prepareIR, synthesizeFromIR } from './prepared.js';
export type {
  MeshChaosProfile,
  MeshProfile,
  MeshProfileOverride,
  TamperResponse,
} from './mesh/profile.js';
export type {
  PreparedConstant,
  PreparedModule,
  PreparedModuleIR,
  PreparedTarget,
  PrepareOptions,
  SynthesizeOptions,
} from './prepared.js';

/**
 * Compiles JavaScript source into a CSP-safe VM-obfuscated output.
 *
 * - `mode: 'selective'` (default): virtualizes functions marked with `"use vmify"`,
 *   keeping surrounding native code and ESM exports intact.
 * - `mode: 'full'`: virtualizes the entire module body into a standalone VM bundle.
 *
 * Equivalent to `synthesizeFromIR(prepareIR(code, options), options)`.
 */
export function obfuscate(code: string, options: ObfuscateOptions = {}): ObfuscateResult {
  assertSupportedOptions(options);
  return synthesizeFromIR(
    prepareIR(code, {
      ...(options.sourceType !== undefined ? { sourceType: options.sourceType } : {}),
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
      ...(options.maxCallDepth !== undefined ? { maxCallDepth: options.maxCallDepth } : {}),
    }),
    options,
  );
}
