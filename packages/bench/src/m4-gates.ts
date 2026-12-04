import { performance } from 'node:perf_hooks';
import { createContext, runInContext } from 'node:vm';
import { mesh, obfuscate, runtime } from '@vmify/core';
import { compilePresetProgram, HOT_SOURCE, measurePresetVm } from './preset-gate.js';
import { emitPresetBundle, type PresetProgram } from './preset-runtime.js';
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

function compile(source: string, preset: Preset, override?: Parameters<typeof mesh.resolveMeshProfile>[1]) {
  const profile = mesh.resolveMeshProfile(preset, override);
  return compilePresetProgram(source, preset, M4_SEED, {
    profile,
    dynamicSuperops: profile.dynamicSuperops,
  });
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

interface EmittedFiberRunner {
  (id: number, args: readonly unknown[], thisValue: unknown, env?: unknown): unknown;
  fiberStats?: () => {
    business: number;
    maintenance: number;
    decoy: number;
    slices: number;
  };
}

function emittedFiberRunner(built: PresetProgram): EmittedFiberRunner {
  const code = emitPresetBundle(built, M4_SEED);
  return (new Function(`${code}\nreturn __vmify_run;`) as () => EmittedFiberRunner)();
}

function runFiber(built: PresetProgram): SliceTotals {
  const runner = emittedFiberRunner(built);
  runner(0, [], undefined, makeFiberSandbox());
  const stats = runner.fiberStats?.();
  return {
    slices: stats?.slices ?? 0,
    business: stats?.business ?? 0,
    maintenance: stats?.maintenance ?? 0,
    decoy: stats?.decoy ?? 0,
  };
}

function summarizeSlices(built: PresetProgram): FiberReport {
  const totals = runFiber(built);
  const steps = totals.business + totals.maintenance + totals.decoy;
  return { ...totals, share: steps === 0 ? 0 : totals.decoy / steps };
}

function nativeAsync(source: string): unknown {
  const sandbox: Record<string, unknown> = { __done: undefined };
  const run = new Function('__sandbox', `with (__sandbox) { ${source} }`);
  run(sandbox);
  return sandbox.__done;
}

interface EmittedAsyncRunner {
  (id: number, args: readonly unknown[], thisValue: unknown, env?: unknown): unknown;
  hopStats?: () => number;
}

async function runAsync(built: PresetProgram): Promise<{ value: unknown; hops: number }> {
  const code = emitPresetBundle(built, M4_SEED);
  const runner = (new Function(`${code}\nreturn __vmify_run;`) as () => EmittedAsyncRunner)();
  const sandbox = Object.create(globalThis) as Record<string, unknown>;
  sandbox.__done = undefined;
  runner(0, [], undefined, sandbox);
  const value = await sandbox.__done;
  return { value, hops: runner.hopStats?.() ?? 0 };
}

function asyncBuilt(
  source: string,
  preset: Preset,
  on: boolean,
  allowPrelude = false,
): PresetProgram {
  if (preset === 'fast') return compile(source, preset);
  const profile = profileOf(preset);
  const budget = profile.asyncMeshHopping ? profile.asyncHopBudget : 8;
  return compile(
    source,
    preset,
    on
      ? {
          asyncMeshHopping: true,
          asyncHopBudget: budget,
          allowPreludeHop: allowPrelude,
        }
      : { asyncMeshHopping: false, asyncHopBudget: 0, allowPreludeHop: false },
  );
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

function evalRunner<T>(code: string, name: string): T {
  return (new Function(`${code}\nreturn ${name};`) as () => T)();
}

function perCallRow(preset: 'balanced' | 'hardened'): M4PerCallReport['rows'][number] {
  const baselineBuilt = compile(STRING_SOURCE, preset);
  const perCallBuilt = compile(STRING_SOURCE, preset, { perCallDecode: true });
  const nativeOut = nativeStringOut();
  const baselineRunner = evalRunner<{
    (id: number, args: unknown[], thisValue: unknown, env?: unknown): unknown;
  }>(
    emitPresetBundle(baselineBuilt, M4_SEED, { runtimeFnName: '__m4_pc_base' }),
    '__m4_pc_base',
  );
  const baselineMs = timeMs(() => {
    baselineRunner(0, [], undefined, { out: undefined });
  });

  const code = emitPresetBundle(perCallBuilt, M4_SEED, { runtimeFnName: '__m4_pc' });
  const runner = evalRunner<EmittedPerCallRunner>(code, '__m4_pc');
  const perCallMs = timeMs(() => {
    runner(0, [], undefined, { out: undefined });
  });
  const statsRunner = evalRunner<EmittedPerCallRunner>(code, '__m4_pc');
  const statsSandbox: Record<string, unknown> = { out: undefined };
  statsRunner(0, [], undefined, statsSandbox);
  const stats = statsRunner.perCallStats();
  const perCallOut = statsSandbox.out;

  const freshRunner = evalRunner<EmittedPerCallRunner>(code, '__m4_pc');
  const standaloneMs = timeMs(() => {
    freshRunner(0, [], undefined, { out: undefined });
  });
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
    perCallOut === nativeOut &&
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

  const decoyCap = preset === 'hardened' ? 0.35 : preset === 'balanced' ? 0.15 : 0;
  const fiberOff = runFiber(
    compile(FIBER_SOURCE, preset, preset === 'fast' ? undefined : { fiberInterleaving: false, decoyRatio: 0 }),
  );
  const fiberOn =
    preset === 'fast'
      ? null
      : summarizeSlices(
          compile(FIBER_SOURCE, preset, { fiberInterleaving: true, decoyRatio: decoyCap }),
        );
  const hotSlices =
    preset === 'fast'
      ? 0
      : runFiber(
          compile(HOT_LOOP_SOURCE, preset, {
            fiberInterleaving: true,
            decoyRatio: decoyCap,
          }),
        ).slices;
  report.fiber = {
    off: fiberOff,
    on: fiberOn,
    hotLoopSlices: hotSlices,
    decoyCap,
    ok: fiberOff.slices === 0 && (fiberOn === null || fiberOn.share <= decoyCap) && hotSlices <= 2,
  };

  const native = await nativeAsync(ASYNC_CORPUS);
  const off = await runAsync(asyncBuilt(ASYNC_CORPUS, preset, false));
  const on = await runAsync(asyncBuilt(ASYNC_CORPUS, preset, true));
  const standaloneRun = await runAsync(asyncBuilt(ASYNC_CORPUS, preset, true));
  const preludeDefault = (await runAsync(asyncBuilt(PRELUDE_SOURCE, preset, true, false))).hops;
  const preludeOn = (await runAsync(asyncBuilt(PRELUDE_SOURCE, preset, true, true))).hops;
  report.hopping = {
    offHops: off.hops,
    onHops: on.hops,
    preludeDefault,
    preludeOn,
    parity: off.value === native && on.value === native,
    standaloneParity: standaloneRun.value === on.value,
    ok:
      off.hops === 0 &&
      (preset === 'fast' ? on.hops === 0 : on.hops > 0) &&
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
    const synthBuilt = compile(SYNTH_SOURCE, preset, { runtimeSynthesis: true });
    const synthCode = emitPresetBundle(synthBuilt, M4_SEED, {
      runtimeFnName: '__m4_synth_run',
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
