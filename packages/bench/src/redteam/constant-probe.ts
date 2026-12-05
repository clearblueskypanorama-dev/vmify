import { runInNewContext } from 'node:vm';

/**
 * `V2-8g` constant-pool tamper probe.
 *
 * A single low byte of one numeric constant in the literal bundle is flipped.
 * This is the semantic probe: the runtime still decodes and executes, so the
 * defence metric is the share of silent wrong answers rather than hard errors.
 */

export const DEFAULT_CONSTANT_SAMPLES = 256;
const CONSTANT_GROUP = /k:\s*\[([^\]]*)\]/g;
const NUMBER = /(^|,\s*)(-?\d+)(?=\s*(?:,|\]|$))/g;

interface ConstantToken {
  readonly start: number;
  readonly text: string;
  readonly value: number;
}

export interface ConstantProbeResult {
  readonly samples: number;
  readonly constants: number;
  readonly errors: number;
  readonly correct: number;
  readonly silentWrong: number;
  readonly silentWrongRate: number;
  readonly firstSilentWrong: number | null;
}

function collectConstants(code: string): ConstantToken[] {
  const tokens: ConstantToken[] = [];
  for (const group of code.matchAll(CONSTANT_GROUP)) {
    const body = group[1] ?? '';
    const base = (group.index ?? 0) + group[0].indexOf('[') + 1;
    for (const match of body.matchAll(NUMBER)) {
      const text = match[2];
      if (text === undefined) continue;
      tokens.push({
        start: base + (match.index ?? 0) + (match[1] ?? '').length,
        text,
        value: Number(text),
      });
    }
  }
  return tokens;
}

export function constantProbe(
  code: string,
  entry: number,
  args: readonly (string | number)[],
  expected: unknown,
  samples = DEFAULT_CONSTANT_SAMPLES,
  timeoutMs = 1000,
): ConstantProbeResult {
  const tokens = collectConstants(code);
  if (tokens.length === 0) throw new RangeError('literal bundle has no numeric constants');
  const count = Math.min(samples, tokens.length);
  const stride = Math.max(1, Math.floor(tokens.length / count));
  const argSource = JSON.stringify(args);
  const baseline = runInNewContext(
    `${code}\n__vmify_run(${entry}, ${argSource}, undefined, {});`,
    { queueMicrotask },
    { timeout: timeoutMs },
  );
  if (!Object.is(baseline, expected)) {
    throw new RangeError('untampered literal bundle returned an unexpected result');
  }
  let errors = 0;
  let correct = 0;
  let silentWrong = 0;
  let firstSilentWrong: number | null = null;

  for (let n = 0; n < count; n++) {
    const index = (n * stride) % tokens.length;
    const token = tokens[index];
    if (token === undefined) continue;
    const next = `${(token.value ^ 0xff) | 0}`;
    const tampered =
      code.slice(0, token.start) + next + code.slice(token.start + token.text.length);
    try {
      const out = runInNewContext(
        `${tampered}\n__vmify_run(${entry}, ${argSource}, undefined, {});`,
        { queueMicrotask },
        { timeout: timeoutMs },
      );
      if (Object.is(out, expected)) {
        correct++;
      } else {
        silentWrong++;
        if (firstSilentWrong === null) firstSilentWrong = index;
      }
    } catch {
      errors++;
    }
  }

  return {
    samples: count,
    constants: tokens.length,
    errors,
    correct,
    silentWrong,
    silentWrongRate: count === 0 ? 0 : silentWrong / count,
    firstSilentWrong,
  };
}
