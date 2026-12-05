import { readFileSync } from 'node:fs';
import { obfuscate, pipeline } from '@vmify/core';
import { compilePresetProgram } from '../preset-gate.js';
import { measureCodeSize } from '../size.js';
import { deobfuscateBundle, staticProbe, type StaticProbeResult } from './static-probe.js';
import { constantProbe, type ConstantProbeResult } from './constant-probe.js';
import { tamperProbe, DEFAULT_TAMPER_SAMPLES, type TamperProbeResult } from './tamper-probe.js';
import { REDTEAM_TARGETS, expectedResult, type RedTeamTarget } from './targets.js';
import {
  DEFAULT_TRACE_LIMIT,
  TRACE_FN,
  compareTraces,
  slotTraceHook,
  type SlotTrace,
  type SlotTraceEvent,
  type TraceComparison,
} from './trace.js';

/**
 * `V2-8g` offline Red-Team harness.
 *
 * Every target is built with the shipped `hardened` preset. Static recovery
 * uses the literal bundle (packed output is opaque by construction), while the
 * tamper probe works on the packed payload. Dynamic tracing compares a normal
 * hardened build against the same build with hot-loop domain encoding off.
 */

export const REDTEAM_SEED = 1;
export const HARDENED_SIZE_CAP_BYTES = 20_480;
export const HARDENED_NS_PER_OP_CAP = 30;

export interface RedTeamOptions {
  readonly samples?: number;
  readonly deobfuscate?: boolean;
  readonly traceLimit?: number;
}

interface TraceRun {
  readonly result: unknown;
  readonly trace: SlotTrace;
}

export interface TargetReport {
  readonly id: string;
  readonly expected: unknown;
  readonly correct: boolean;
  readonly sourceBytes: number;
  readonly bundle: {
    readonly rawBytes: number;
    readonly minGzipBytes: number;
    readonly withinCap: boolean;
  };
  readonly static: StaticProbeResult;
  readonly dynamic: {
    readonly reads: number;
    readonly writes: number;
    readonly compared: number;
    readonly mismatches: number;
    readonly mismatchRate: number;
    readonly aligned: boolean;
    readonly truncated: boolean;
  };
  readonly tamper: {
    readonly packed: TamperProbeResult;
    readonly constants: ConstantProbeResult;
  };
}

export interface RedTeamReport {
  readonly measuredAt: string;
  readonly preset: 'hardened';
  readonly seed: number;
  readonly targets: readonly TargetReport[];
  readonly deobfuscator: { readonly name: string; readonly version: string; readonly outputBytes: number } | null;
  readonly budget: {
    readonly hardenedSizeCapBytes: number;
    readonly hardenedNsPerOpCap: number;
    readonly m4: {
      readonly minGzipBytes: number | null;
      readonly nsPerOp: Readonly<Record<string, number>>;
    };
    readonly ok: boolean;
  };
  readonly summary: {
    readonly targets: number;
    readonly correct: number;
    readonly staticFailureRate: number;
    readonly dynamicMismatchRate: number;
    readonly packedTamperRate: number;
    readonly constantTamperRate: number;
    readonly ok: boolean;
  };
}

function emitTraced(
  built: ReturnType<typeof compilePresetProgram>,
  seed: number,
): string {
  const hooks = [...built.hooks, slotTraceHook()];
  return pipeline.emitPresetProgram(built, { seed, packaging: 'literal', hooks });
}

function runTrace(
  code: string,
  target: RedTeamTarget,
  limit: number,
): TraceRun {
  const factory = new Function(`${code}\nreturn __vmify_run;`) as () => (
    id: number,
    args: readonly unknown[],
    thisValue: unknown,
    env?: Record<string, unknown>,
  ) => unknown;
  const runner = factory();
  const events: SlotTraceEvent[] = [];
  let reads = 0;
  let writes = 0;
  let truncated = false;
  const globals = globalThis as Record<string, unknown>;
  const previous = globals[TRACE_FN];
  globals[TRACE_FN] = (kind: number, at: number, value: unknown): unknown => {
    if (kind === 0) reads++;
    else writes++;
    if (events.length < limit) events.push({ kind: kind === 0 ? 0 : 1, at, value });
    else truncated = true;
    return value;
  };
  try {
    const result = runner(target.entry, [...target.args], undefined, {});
    return { result, trace: { events, reads, writes, truncated } };
  } finally {
    if (previous === undefined) delete globals[TRACE_FN];
    else globals[TRACE_FN] = previous;
  }
}

function readM4Budget(): {
  minGzipBytes: number | null;
  nsPerOp: Record<string, number>;
} {
  try {
    const path = new URL('../../../../reports/m4-gates.json', import.meta.url);
    const report = JSON.parse(readFileSync(path, 'utf8')) as {
      presets?: {
        hardened?: {
          size?: { minGzipBytes?: number };
          vm?: readonly { kernel?: string; nsPerOp?: number }[];
        };
      };
    };
    const hardened = report.presets?.hardened;
    const nsPerOp: Record<string, number> = {};
    for (const row of hardened?.vm ?? []) {
      if (row.kernel !== undefined && row.nsPerOp !== undefined) {
        nsPerOp[row.kernel] = row.nsPerOp;
      }
    }
    return {
      minGzipBytes: hardened?.size?.minGzipBytes ?? null,
      nsPerOp,
    };
  } catch {
    return { minGzipBytes: null, nsPerOp: {} };
  }
}

function correctResult(actual: unknown, expected: unknown): boolean {
  return Object.is(actual, expected);
}

export async function runRedTeam(options: RedTeamOptions = {}): Promise<RedTeamReport> {
  const samples = options.samples ?? DEFAULT_TAMPER_SAMPLES;
  const traceLimit = options.traceLimit ?? DEFAULT_TRACE_LIMIT;
  const deobfuscate = options.deobfuscate === true;
  const m4 = readM4Budget();
  const targets: TargetReport[] = [];
  let deobfuscator: RedTeamReport['deobfuscator'] = null;

  let staticMissed = 0;
  let staticTotal = 0;
  let dynamicCompared = 0;
  let dynamicMismatches = 0;
  let packedSamples = 0;
  let packedSilentWrong = 0;
  let constantSamples = 0;
  let constantSilentWrong = 0;

  for (const target of REDTEAM_TARGETS) {
    const expected = expectedResult(target);
    const built = compilePresetProgram(target.source, 'hardened', REDTEAM_SEED);
    const plain = compilePresetProgram(target.source, 'hardened', REDTEAM_SEED, {
      profile: { hotLoopDomainEncode: false },
    });
    const hardenedRun = runTrace(emitTraced(built, REDTEAM_SEED), target, traceLimit);
    const plainRun = runTrace(emitTraced(plain, REDTEAM_SEED), target, traceLimit);
    const comparison: TraceComparison = compareTraces(plainRun.trace, hardenedRun.trace);

    const literal = obfuscate(target.source, {
      preset: 'hardened',
      mode: 'full',
      seed: REDTEAM_SEED,
      packaging: 'literal',
    });
    let deobfuscated: string | undefined;
    if (deobfuscate) {
      try {
        const result = await deobfuscateBundle(literal.code);
        deobfuscated = result.code;
        deobfuscator = {
          name: 'webcrack',
          version: result.version,
          outputBytes: result.code.length,
        };
      } catch {
        deobfuscated = undefined;
      }
    }
    const staticResult = staticProbe(literal.code, target.tokens, deobfuscated);

    const packed = obfuscate(target.source, {
      preset: 'hardened',
      mode: 'full',
      seed: REDTEAM_SEED,
      packaging: 'packed',
    });
    const tamper = tamperProbe(packed.code, target.entry, target.args, expected, samples);
    const constants = constantProbe(literal.code, target.entry, target.args, expected, samples);
    const size = measureCodeSize(packed.code);
    const withinCap = size.minGzipBytes <= HARDENED_SIZE_CAP_BYTES;

    staticMissed += staticResult.missed.length;
    staticTotal += staticResult.total;
    dynamicCompared += comparison.compared;
    dynamicMismatches += comparison.mismatches;
    packedSamples += tamper.samples;
    packedSilentWrong += tamper.silentWrong;
    constantSamples += constants.samples;
    constantSilentWrong += constants.silentWrong;

    targets.push({
      id: target.id,
      expected,
      correct: correctResult(hardenedRun.result, expected),
      sourceBytes: Buffer.byteLength(target.source, 'utf8'),
      bundle: {
        rawBytes: size.rawBytes,
        minGzipBytes: size.minGzipBytes,
        withinCap,
      },
      static: staticResult,
      dynamic: {
        reads: hardenedRun.trace.reads,
        writes: hardenedRun.trace.writes,
        compared: comparison.compared,
        mismatches: comparison.mismatches,
        mismatchRate: comparison.mismatchRate,
        aligned: comparison.aligned,
        truncated: hardenedRun.trace.truncated,
      },
      tamper: { packed: tamper, constants },
    });
  }

  const nsPerOp = Object.values(m4.nsPerOp);
  const budgetOk =
    targets.every((target) => target.bundle.withinCap) &&
    (m4.minGzipBytes === null || m4.minGzipBytes <= HARDENED_SIZE_CAP_BYTES) &&
    (nsPerOp.length === 0 ||
      nsPerOp.every((value) => value <= HARDENED_NS_PER_OP_CAP));

  const correct = targets.filter((target) => target.correct).length;
  const report: RedTeamReport = {
    measuredAt: new Date().toISOString().slice(0, 10),
    preset: 'hardened',
    seed: REDTEAM_SEED,
    targets,
    deobfuscator,
    budget: {
      hardenedSizeCapBytes: HARDENED_SIZE_CAP_BYTES,
      hardenedNsPerOpCap: HARDENED_NS_PER_OP_CAP,
      m4,
      ok: budgetOk,
    },
    summary: {
      targets: targets.length,
      correct,
      staticFailureRate: staticTotal === 0 ? 0 : staticMissed / staticTotal,
      dynamicMismatchRate: dynamicCompared === 0 ? 0 : dynamicMismatches / dynamicCompared,
      packedTamperRate: packedSamples === 0 ? 0 : packedSilentWrong / packedSamples,
      constantTamperRate:
        constantSamples === 0 ? 0 : constantSilentWrong / constantSamples,
      ok: correct === targets.length && budgetOk,
    },
  };
  return report;
}
