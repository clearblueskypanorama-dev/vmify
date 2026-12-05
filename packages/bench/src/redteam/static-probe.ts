import type { StaticToken } from './targets.js';

/**
 * `V2-8g` static disassembly probe.
 *
 * A token counts as recovered when the emitted bundle or its deobfuscated form
 * still contains one of the spellings the original source used. The failure
 * rate is the defence metric: higher means the static reader found less.
 */

export interface StaticProbeResult {
  readonly recovered: readonly string[];
  readonly missed: readonly string[];
  readonly total: number;
  readonly failureRate: number;
}

export function staticProbe(
  code: string,
  tokens: readonly StaticToken[],
  deobfuscated?: string,
): StaticProbeResult {
  const recovered: string[] = [];
  const missed: string[] = [];
  for (const token of tokens) {
    const found = token.variants.some(
      (variant) =>
        code.includes(variant) ||
        (deobfuscated !== undefined && deobfuscated.includes(variant)),
    );
    if (found) recovered.push(token.label);
    else missed.push(token.label);
  }
  return {
    recovered,
    missed,
    total: tokens.length,
    failureRate: tokens.length === 0 ? 0 : missed.length / tokens.length,
  };
}

/** Runs the same isolated Tier 1 deobfuscator used by the `D31` report. */
export async function deobfuscateBundle(code: string): Promise<{ code: string; version: string }> {
  const { webcrack } = await import('webcrack');
  const result = await webcrack(code, {
    jsx: false,
    unpack: true,
    deobfuscate: true,
    unminify: true,
  });
  const { createRequire } = await import('node:module');
  const { dirname, join } = await import('node:path');
  const { readFileSync } = await import('node:fs');
  const require = createRequire(import.meta.url);
  const version = (
    JSON.parse(
      readFileSync(join(dirname(require.resolve('webcrack')), '..', 'package.json'), 'utf8'),
    ) as { version: string }
  ).version;
  return { code: result.code, version };
}
