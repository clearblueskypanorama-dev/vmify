import { runInNewContext } from 'node:vm';

/**
 * `V2-8g` 1-byte tamper probe.
 *
 * The packed payload is decoded from the bundle, one byte is flipped per
 * sample, and the tampered bundle runs in an isolated context. The defence
 * metric is the share of flips that return a wrong answer without throwing.
 */

export const DEFAULT_TAMPER_SAMPLES = 256;
const PAYLOAD_PATTERN = /(['"])([A-Za-z0-9+/=]{80,})\1/g;

export interface TamperProbeResult {
  readonly samples: number;
  readonly errors: number;
  readonly correct: number;
  readonly silentWrong: number;
  readonly silentWrongRate: number;
  readonly payloadBytes: number;
  /** First sampled byte that produced a silent wrong answer, if any. */
  readonly firstSilentWrong: number | null;
}

interface PayloadSite {
  readonly start: number;
  readonly end: number;
  readonly base64: string;
}

function findPayload(code: string): PayloadSite {
  let best: PayloadSite | null = null;
  for (const match of code.matchAll(PAYLOAD_PATTERN)) {
    const base64 = match[2];
    const index = match.index;
    if (base64 === undefined || index === undefined) continue;
    if (best === null || base64.length > best.base64.length) {
      best = {
        start: index + 1,
        end: index + 1 + base64.length,
        base64,
      };
    }
  }
  if (best === null) throw new RangeError('packed bundle has no base64 payload');
  return best;
}

function tamperIndices(length: number, samples: number): number[] {
  if (length === 0) return [];
  const count = Math.min(samples, length);
  const stride = Math.max(1, Math.floor(length / count));
  const indices: number[] = [];
  for (let n = 0; n < count; n++) indices.push((n * stride) % length);
  return indices;
}

export function tamperProbe(
  code: string,
  entry: number,
  args: readonly (string | number)[],
  expected: unknown,
  samples = DEFAULT_TAMPER_SAMPLES,
  timeoutMs = 1000,
): TamperProbeResult {
  const site = findPayload(code);
  const decoded = Buffer.from(site.base64, 'base64');
  const indices = tamperIndices(decoded.length, samples);
  const argSource = JSON.stringify(args);
  const baseline = runInNewContext(
    `${code}\n__vmify_run(${entry}, ${argSource}, undefined, {});`,
    { queueMicrotask },
    { timeout: timeoutMs },
  );
  if (!Object.is(baseline, expected)) {
    throw new RangeError('untampered packed bundle returned an unexpected result');
  }
  let errors = 0;
  let correct = 0;
  let silentWrong = 0;
  let firstSilentWrong: number | null = null;

  for (const index of indices) {
    const copy = Buffer.from(decoded);
    copy[index] = (copy[index] ?? 0) ^ 0xff;
    const payload = copy.toString('base64');
    if (payload.length !== site.base64.length) {
      // Base64 padding must stay stable for a byte-level probe.
      throw new RangeError('tampered payload changed its encoded length');
    }
    const tampered =
      code.slice(0, site.start) + payload + code.slice(site.end);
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
    samples: indices.length,
    errors,
    correct,
    silentWrong,
    silentWrongRate: indices.length === 0 ? 0 : silentWrong / indices.length,
    payloadBytes: decoded.length,
    firstSilentWrong,
  };
}
