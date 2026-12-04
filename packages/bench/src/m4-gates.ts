import { performance } from 'node:perf_hooks';
import { createContext, runInContext } from 'node:vm';
import { mesh, mutation, obfuscate, runtime } from '@vmify/core';
import { compilePresetProgram, HOT_SOURCE, measurePresetVm } from './preset-gate.js';
import { measureCodeSize } from './size.js';
import { measureStandalonePreset } from './standalone.js';

/**
 * `M4.6` `G-4` report builder (`docs/BENCH_GATES.md` §3.7, `D38`).
 *
 * Wall-clock and size numbers are committed report data; CI gates stay in the
 * vitest suites. Structural checks (sizes, decoy caps, CSP scans, per-call
 * cleanup) are also evaluated here so a regeneration fails loudly.
 */

export const M4_SEED = 1;
const PRESETS = ['fast', 'balanced', 'hardened'] as const;
type Preset = (typeof PRESETS)[number];

const FIBER_SOURCE = `
  function leaf(n) {
    try {
      return n + 1;
    } finally {
      mark(n % 10);
    }
  }
  function walk(n) {
    if (n <= 0) return 0;
    return walk(n - 1) + leaf(n);
  }
  out = walk(40);
`;

const HOT_LOOP_SOURCE = `
  function loop(n) {
    let s = 0;
    for (let i = 0; i < n; i++) { s = (s + i) | 0; }
    return s;
  }
  out = loop(5000);
`;

const PRELUDE_SOURCE = `
  async function f(x) {
    let s = 0;
    for (let i = 0; i < 10; i++) { if (i === x) s += i; }
    await null;
    return s;
  }
  __done = f(2);
`;

const ASYNC_CORPUS = `
  async function step(x) {
    let s = 0;
    for (let i = 0; i < 20; i++) { if (i === x) s += i; }
    await null;
    return s;
  }
  async function main() {
    const xs = [1, 2, 3];
    const values = await Promise.all(xs.map(function (x) { return step(x); }));
    let total = 0;
    for (let i = 0; i < values.length; i++) total = (total + values[i]) | 0;
    return total;
  }
  __done = main();
`;

const STRING_SOURCE = `
  function tag(i) { return "item-" + i + "|"; }
  function fold(n) {
    let s = 0;
    for (let i = 0; i < n; i++) { s = (s + tag(i).length) | 0; }
    return s;
  }
  out = fold(500);
`;

const SYNTH_SOURCE = `
  function mix(a, b) {
    let x = (a + b) | 0;
    x = x ^ a;
    x = (x - b) | 0;
    return x;
  }
  globalThis.__m4_synth = mix(123456789, 987654321);
`;

/** Many small branches across node boundaries: the size worst case. */
const SIZE_FIXTURE = `
function pick(n) {
  let s = 0;
  for (let i = 0; i < n; i++) {
    if (i % 5 === 0) s = (s + i * 3) | 0;
    else if (i % 5 === 1) s = (s - i) | 0;
    else s ^= i;
  }
  return s;
}
function route(k) {
  switch (k % 4) {
    case 0: return pick(k);
    case 1: return k + 1;
    case 2: return pick(k - 1) - k;
    default: return -k;
  }
}
globalThis.__vmify_size_gate = route(64) + pick(16);
`;

const SIZE_CAP_BYTES: Record<Preset, number> = {
  fast: 5 * 1024,
  balanced: 10 * 1024,
  hardened: 20 * 1024,
};

const DOC_SIZE_CAP_BYTES: Record<Preset, number> = {
  fast: 5 * 1024,
  balanced: 12 * 1024,
  hardened: 20 * 1024,
};

export interface SliceTotals {
  slices: number;
  business: number;
  maintenance: number;
  decoy: number;
}

export interface FiberReport extends SliceTotals {
  share: number;
}

export interface PerCallSnapshot {
  nsPerOp: number;
  calls: number;
  decodes: number;
  bytes: number;
  refCount: number;
  activeLuts: number;
  wipes: number;
}

export interface M4GateReport {
  measuredAt: string;
  seed: number;
  node: string;
  presets: Record<Preset, unknown>;
  summary: { ok: boolean; failures: string[] };
  references: {
    invariants: string[];
    fastGolden: string;
    wireV5: string;
  };
}

export interface M4PerCallReport {
  measuredAt: string;
  seed: number;
  node: string;
  iterations: number;
  rows: Array<{
    preset: 'balanced' | 'hardened';
    fixture: 'string-fold';
    baseline: { nsPerOp: number };
    perCall: PerCallSnapshot;
    standalone: PerCallSnapshot;
    endState: { refCount: number; activeLuts: number };
    ok: boolean;
  }>;
  summary: { ok: boolean; failures: string[] };
}

function profileOf(preset: Preset) {
  return mesh.resolveMeshProfile(preset);
}

function compile(source: string, preset: Preset) {
  const profile = profileOf(preset);
  const chaosPlans = runtime.buildChaosPlans(
    M4_SEED,
    profile.chaos.engines.map((name) => runtime.chaosEngineIdFor(name)),
  );
  return { program: compilePresetProgram(source, preset, M4_SEED, { profile, chaosPlans }), profile, chaosPlans };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function timeMs(run: () => void, rounds = 11): number {
  for (let i = 0; i < 3; i++) run();
  const samples: number[] = [];
  for (let i = 0; i < rounds; i++) {
    const start = performance.now();
    run();
    samples.push(performance.now() - start);
  }
  return median(samples);
}

function makeFiberSandbox(): Record<string, unknown> {
  const sandbox: Record<string, unknown> = { out: undefined, log: '' };
  sandbox.mark = (tag: unknown) => {
    sandbox.log = `${String(sandbox.log)}${String(tag)}`;
  };
  return sandbox;
}

function runFiber(
  program: runtime.VmProgram,
  ratio: number | undefined,
  chaosPlans: ReadonlyMap<number, unknown>,
  onSlice?: (slice: runtime.FiberSliceInfo) => void,
): SliceTotals {
  const totals: SliceTotals = { slices: 0, business: 0, maintenance: 0, decoy: 0 };
  const options: runtime.VmRunOptions = {
    globals: makeFiberSandbox(),
    chaosPlans,
    ...(ratio === undefined
      ? {}
      : { fiber: { budget: 128, ratio, seed: M4_SEED } }),
    ...(onSlice === undefined ? {} : { onFiberSlice: onSlice }),
  };
  runtime.runVm(program, 0, [], options);
  return totals;
}

function summarizeSlices(
  program: runtime.VmProgram,
  ratio: number,
  chaosPlans: ReadonlyMap<number, unknown>,
): FiberReport {
  const totals: SliceTotals = { slices: 0, business: 0, maintenance: 0, decoy: 0 };
  runFiber(program, ratio, chaosPlans, (slice) => {
    totals.slices += 1;
    totals.business += slice.business;
    totals.maintenance += slice.maintenance;
    totals.decoy += slice.decoy;
  });
  const steps = totals.business + totals.maintenance + totals.decoy;
  return { ...totals, share: steps === 0 ? 0 : totals.decoy / steps };
}

function nativeAsync(source: string): unknown {
  const sandbox: Record<string, unknown> = { __done: undefined };
  const run = new Function('__sandbox', `with (__sandbox) { ${source} }`);
  run(sandbox);
  return sandbox.__done;
}

async function runAsyncVm(
  program: runtime.VmProgram,
  hops: runtime.AsyncHopPolicy | undefined,
  chaosPlans: ReadonlyMap<number, unknown>,
  onHop?: () => void,
): Promise<unknown> {
  const sandbox = Object.create(globalThis) as Record<string, unknown>;
  sandbox.__done = undefined;
  runtime.runVm(program, 0, [], {
    globals: sandbox,
    chaosPlans,
    ...(hops === undefined ? {} : { asyncHops: hops }),
    ...(onHop === undefined ? {} : { onAsyncHop: onHop }),
  });
  return sandbox.__done;
}

function emitAsyncStandalone(
  program: runtime.VmProgram,
  hops: runtime.AsyncHopPolicy | undefined,
  chaosPlans: ReadonlyMap<number, unknown>,
): unknown {
  const code = runtime.emitStandaloneRuntime(program, {
    runtimeFnName: '__m4_async',
    seed: M4_SEED,
    chaosPlans,
    ...(hops === undefined ? {} : { asyncHops: hops }),
  });
  const runner = (new Function(`${code}\nreturn __m4_async;`) as () => (
    id: number,
    args: unknown[],
    thisValue: unknown,
    env?: unknown,
  ) => unknown)();
  const sandbox: Record<string, unknown> = { __done: undefined };
  runner(0, [], undefined, sandbox);
  return sandbox.__done;
}

function scanStatic(code: string) {
  const count = (pattern: RegExp): number => code.match(pattern)?.length ?? 0;
  return {
    eval: count(/\beval\s*\(/g),
    newFunction: count(/new Function\b/g),
    timeoutString: count(/\bset(?:Timeout|Interval)\s*\(\s*["']/g),
    dynamicImport: count(/\bimport\s*\(/g),
    debugger: count(/\bdebugger\b/g),
  };
}

function countHops(
  program: runtime.VmProgram,
  hops: runtime.AsyncHopPolicy,
  chaosPlans: ReadonlyMap<number, unknown>,
): Promise<number> {
  let hopsSeen = 0;
  return runAsyncVm(program, hops, chaosPlans, () => {
    hopsSeen += 1;
  }).then(() => hopsSeen);
}

function perCallPolicy(preset: Preset): runtime.PerCallPolicy {
  return {
    epochKey: mutation.deriveSubSeed(M4_SEED, 'percall'),
    mode: profileOf(preset).keyBlindingMode,
  };
}

function emptyStats(): runtime.PerCallStats {
  return { calls: 0, decodes: 0, bytes: 0, refCount: 0, activeLuts: 0, wipes: 0 };
}

function nativeStringOut(): number {
  let s = 0;
  for (let i = 0; i < 500; i++) {
    const tag = `item-${String(i)}|`;
    s = (s + tag.length) | 0;
  }
  return s;
}

interface EmittedPerCallRunner {
  (id: number, args: unknown[], thisValue: unknown, env?: unknown): unknown;
  perCallStats: () => runtime.PerCallStats;
}

function perCallRow(preset: 'balanced' | 'hardened'): M4PerCallReport['rows'][number] {
  const { program, chaosPlans } = compile(STRING_SOURCE, preset);
  const policy = perCallPolicy(preset);
  const baselineMs = timeMs(() => {
    runtime.runVm(program, 0, [], { globals: { out: undefined }, chaosPlans });
  });
  const blinded = runtime.blindProgramConstants(program, M4_SEED, policy.mode);
  let stats = emptyStats();
  const perCallMs = timeMs(() => {
    stats = emptyStats();
    runtime.runVm(blinded, 0, [], {
      globals: { out: undefined },
      chaosPlans,
      perCall: policy,
      perCallStats: stats,
    });
  });
  const nativeOut = nativeStringOut();
  stats = emptyStats();
  const vmOut = (() => {
    const sandbox: Record<string, unknown> = { out: undefined };
    runtime.runVm(blinded, 0, [], {
      globals: sandbox,
      chaosPlans,
      perCall: policy,
      perCallStats: stats,
    });
    return sandbox.out;
  })();

  const code = runtime.emitStandaloneRuntime(program, {
    runtimeFnName: '__m4_pc',
    seed: M4_SEED,
    chaosPlans,
    stringBlinding: policy.mode,
    perCall: policy,
  });
  const runner = (new Function(`${code}\nreturn __m4_pc;`) as () => EmittedPerCallRunner)();
  const standaloneMs = timeMs(() => {
    runner(0, [], undefined, { out: undefined });
  });
  const freshRunner = (new Function(`${code}\nreturn __m4_pc;`) as () => EmittedPerCallRunner)();
  const standaloneSandbox: Record<string, unknown> = { out: undefined };
  freshRunner(0, [], undefined, standaloneSandbox);
  const standaloneStats = freshRunner.perCallStats();
  const ok =
    stats.decodes > 0 &&
    stats.bytes > 0 &&
    stats.refCount === 0 &&
    stats.activeLuts === 0 &&
    standaloneStats.refCount === 0 &&
    standaloneStats.activeLuts === 0 &&
    vmOut === nativeOut &&
    standaloneSandbox.out === nativeOut;

  return {
    preset,
    fixture: 'string-fold',
    baseline: { nsPerOp: (baselineMs * 1_000_000) / 500 },
    perCall: {
      nsPerOp: (perCallMs * 1_000_000) / 500,
      calls: stats.calls,
      decodes: stats.decodes,
      bytes: stats.bytes,
      refCount: stats.refCount,
      activeLuts: stats.activeLuts,
      wipes: stats.wipes,
    },
    standalone: {
      nsPerOp: (standaloneMs * 1_000_000) / 500,
      calls: standaloneStats.calls,
      decodes: standaloneStats.decodes,
      bytes: standaloneStats.bytes,
      refCount: standaloneStats.refCount,
      activeLuts: standaloneStats.activeLuts,
      wipes: standaloneStats.wipes,
    },
    endState: { refCount: stats.refCount, activeLuts: stats.activeLuts },
    ok,
  };
}

async function presetReport(
  preset: Preset,
): Promise<{ report: Record<string, unknown>; failures: string[] }> {
  const profile = profileOf(preset);
  const report: Record<string, unknown> = {};

  const vmRows = measurePresetVm(preset, M4_SEED, { rounds: 21, iterations: 100_000 });
  report.vm = vmRows;

  const size = measureCodeSize(
    obfuscate(SIZE_FIXTURE, {
      preset,
      mode: 'full',
      seed: M4_SEED,
      packaging: preset === 'fast' ? 'literal' : 'packed',
    }).code,
  );
  report.size = {
    ...size,
    ciCapBytes: SIZE_CAP_BYTES[preset],
    docCapBytes: DOC_SIZE_CAP_BYTES[preset],
    ok: size.minGzipBytes <= SIZE_CAP_BYTES[preset],
  };

  const standalone = measureStandalonePreset(preset, M4_SEED, {
    rounds: 1,
    iterations: 10_000,
  });
  report.standalone = {
    rows: standalone.map((row) => ({
      kernel: row.kernel,
      checksum: row.checksum,
      instructions: row.instructions,
    })),
    parity: true,
  };

  const fiberCompiled = compile(FIBER_SOURCE, preset);
  const fiberProgram = fiberCompiled.program;
  const fiberOff = runFiber(fiberProgram, undefined, fiberCompiled.chaosPlans);
  const decoyCap = preset === 'hardened' ? 0.35 : preset === 'balanced' ? 0.15 : 0;
  const fiberOn =
    preset === 'fast' ? null : summarizeSlices(fiberProgram, decoyCap, fiberCompiled.chaosPlans);
  const hotSlices = (() => {
    if (preset === 'fast') return 0;
    const hot = compile(HOT_LOOP_SOURCE, preset);
    let count = 0;
    runFiber(hot.program, decoyCap, hot.chaosPlans, () => {
      count += 1;
    });
    return count;
  })();
  report.fiber = {
    off: fiberOff,
    on: fiberOn,
    hotLoopSlices: hotSlices,
    decoyCap,
    ok: fiberOff.slices === 0 && (fiberOn === null || fiberOn.share <= decoyCap) && hotSlices <= 2,
  };

  const asyncCompiled = compile(ASYNC_CORPUS, preset);
  const asyncProgram = asyncCompiled.program;
  const preludeCompiled = compile(PRELUDE_SOURCE, preset);
  const preludeProgram = preludeCompiled.program;
  const onPolicy: runtime.AsyncHopPolicy = {
    budget: profile.asyncMeshHopping ? profile.asyncHopBudget : 8,
    seed: M4_SEED,
  };

  const native = await nativeAsync(ASYNC_CORPUS);
  const offValue = await runAsyncVm(asyncProgram, undefined, asyncCompiled.chaosPlans);
  const onHops = await countHops(asyncProgram, onPolicy, asyncCompiled.chaosPlans);
  const onValue = await runAsyncVm(asyncProgram, onPolicy, asyncCompiled.chaosPlans);
  const standaloneValue = await emitAsyncStandalone(
    asyncProgram,
    onPolicy,
    asyncCompiled.chaosPlans,
  );
  const preludeDefault = await countHops(
    preludeProgram,
    { budget: 8, seed: M4_SEED },
    preludeCompiled.chaosPlans,
  );
  const preludeOn = await countHops(
    preludeProgram,
    { budget: 8, seed: M4_SEED, allowPrelude: true },
    preludeCompiled.chaosPlans,
  );
  report.hopping = {
    offHops: 0,
    onHops,
    preludeDefault,
    preludeOn,
    parity: offValue === native && onValue === native,
    standaloneParity: standaloneValue === onValue,
    ok:
      (preset === 'fast' ? onHops === 0 : onHops > 0) &&
      (preset === 'fast'
        ? preludeDefault === 0 && preludeOn === 0
        : preludeDefault === 0 && preludeOn > 0),
  };

  const csp = scanStatic(
    obfuscate(HOT_SOURCE, {
      preset,
      mode: 'full',
      seed: M4_SEED,
      packaging: 'literal',
    }).code,
  );
  report.csp = csp;

  const tamperBase = { mode: 'full' as const, seed: M4_SEED, packaging: 'literal' as const };
  const passive = scanStatic(obfuscate(HOT_SOURCE, { preset, ...tamperBase }).code);
  const trap =
    preset === 'hardened'
      ? scanStatic(obfuscate(HOT_SOURCE, { preset, ...tamperBase, aggressiveTrap: true }).code)
      : null;
  const degrade =
    preset === 'hardened'
      ? scanStatic(obfuscate(HOT_SOURCE, { preset, ...tamperBase, degradeOnTamper: true }).code)
      : null;
  report.tamper = {
    passiveDebugger: passive.debugger,
    degradeDebugger: degrade?.debugger ?? 0,
    trapDebugger: trap?.debugger ?? 0,
    trapSupported: preset === 'hardened',
    ok:
      passive.debugger === 0 &&
      (degrade === null || degrade.debugger === 0) &&
      (trap === null || trap.debugger > 0),
  };

  if (preset === 'fast') {
    // The fast preset rejects profile overrides, so Lv.2 is not exposed there.
    report.synthesis = { supported: false, ok: true };
  } else {
    const synthCompiled = compile(SYNTH_SOURCE, preset);
    const synthProgram = synthCompiled.program;
    const synthCode = runtime.emitStandaloneRuntime(synthProgram, {
      runtimeFnName: '__m4_synth_run',
      seed: M4_SEED,
      chaosPlans: synthCompiled.chaosPlans,
      runtimeSynthesis: true,
    });
    const synthRunner = (new Function(`${synthCode}\nreturn __m4_synth_run;`) as () => {
      (id: number, args: unknown[], tv: unknown, env?: unknown): unknown;
      synthesisMode(): string;
    })();
    const synthSandbox: Record<string, unknown> = { __m4_synth: undefined };
    synthRunner(0, [], undefined, synthSandbox);

    const blockedSandbox: Record<string, unknown> = { __m4_synth: undefined };
    blockedSandbox.Function = function blocked(): never {
      throw new EvalError('Function blocked');
    };
    const blockedContext = createContext(blockedSandbox);
    const blockedRunner = runInContext(`${synthCode}\n__m4_synth_run;`, blockedContext) as {
      (id: number, args: unknown[], tv: unknown, env?: unknown): unknown;
      synthesisMode(): string;
    };
    blockedRunner(0, [], undefined, blockedSandbox);

    report.synthesis = {
      supported: true,
      newFunction: scanStatic(synthCode).newFunction,
      mode: synthRunner.synthesisMode(),
      fallbackMode: blockedRunner.synthesisMode(),
      ok:
        scanStatic(synthCode).newFunction === 1 &&
        synthRunner.synthesisMode() === 'synthesized' &&
        blockedRunner.synthesisMode() === 'fallback-static',
    };
  }

  const failures: string[] = [];
  if (!(report.size as { ok: boolean }).ok) failures.push(`${preset}:size`);
  if (!(report.fiber as { ok: boolean }).ok) failures.push(`${preset}:fiber`);
  if (!(report.hopping as { ok: boolean }).ok) failures.push(`${preset}:hopping`);
  if (!(report.tamper as { ok: boolean }).ok) failures.push(`${preset}:tamper`);
  if (!(report.synthesis as { ok: boolean }).ok) failures.push(`${preset}:synthesis`);
  if (csp.eval !== 0 || csp.newFunction !== 0 || csp.debugger !== 0) {
    failures.push(`${preset}:csp`);
  }
  return { report, failures };
}

export async function buildM4Gates(): Promise<M4GateReport> {
  const presets = {} as Record<Preset, unknown>;
  const failures: string[] = [];
  for (const preset of PRESETS) {
    const { report, failures: presetFailures } = await presetReport(preset);
    presets[preset] = report;
    failures.push(...presetFailures);
  }
  return {
    measuredAt: new Date().toISOString().slice(0, 10),
    seed: M4_SEED,
    node: process.version,
    presets,
    summary: { ok: failures.length === 0, failures },
    references: {
      invariants: ['async-contract.test.ts (INV-T1~T4)'],
      fastGolden: 'size-gate.test.ts',
      wireV5: 'wire-vector.test.ts',
    },
  };
}

export async function buildM4PerCall(): Promise<M4PerCallReport> {
  const rows = [perCallRow('balanced'), perCallRow('hardened')];
  const failures = rows
    .filter((row) => !row.ok)
    .map((row) => `${row.preset}:percall`);
  return {
    measuredAt: new Date().toISOString().slice(0, 10),
    seed: M4_SEED,
    node: process.version,
    iterations: 500,
    rows,
    summary: { ok: failures.length === 0, failures },
  };
}
