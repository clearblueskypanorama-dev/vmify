import { parseSync } from 'oxc-parser';
import {
  DEFAULT_MAX_CALL_DEPTH,
  type CompileMode,
  type ObfuscateOptions,
  type ObfuscatePreset,
  type ObfuscateResult,
} from './options.js';

export * from './options.js';
export * from './ir/index.js';
export * as isa from './isa/index.js';
export * from './backends/index.js';
export * as frontend from './frontend/index.js';
export * as runtime from './runtime/index.js';

function normalizeSeed(seed: number | string | undefined): number {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return seed >>> 0;
  }
  if (typeof seed === 'string') {
    let h = 0x811c9dc5;
    for (let i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  }
  return 0x5f3759df;
}

/**
 * Phase 0 scaffold entry point.
 * Parses input JS via oxc-parser and validates options; full compilation pipeline lands in Phase 1+.
 */
export function obfuscate(code: string, options: ObfuscateOptions = {}): ObfuscateResult {
  const preset: ObfuscatePreset = options.preset ?? 'balanced';
  const mode: CompileMode = options.mode ?? 'selective';
  const sourceType = options.sourceType ?? 'module';
  const seed = normalizeSeed(options.seed);
  const maxCallDepth = options.maxCallDepth ?? DEFAULT_MAX_CALL_DEPTH;

  if (maxCallDepth <= 0 || !Number.isInteger(maxCallDepth)) {
    throw new RangeError(`maxCallDepth must be a positive integer, got ${String(maxCallDepth)}`);
  }

  const filename = sourceType === 'module' ? 'input.mjs' : 'input.cjs';
  const parsed = parseSync(filename, code, { sourceType, showSemanticErrors: true });
  if (parsed.errors.length > 0) {
    const first = parsed.errors[0];
    throw new SyntaxError(first?.message ?? 'Failed to parse input JavaScript');
  }

  return {
    code,
    metadata: {
      preset,
      mode,
      seed,
      virtualizedFunctions: [],
    },
  };
}
