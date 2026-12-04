import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_MAX_CALL_DEPTH, isa, mesh, runtime } from '@vmify/core';
import { createArrayScanInput } from './kernels.js';
import { compilePresetProgram, HOT_SOURCE } from './preset-gate.js';

/**
 * Standalone JS measurement for the M3.3 gates (`docs/BENCH_GATES.md` §3.6).
 *
 * The emitted bundle runs in a fresh Node process through a data-URL-free ESM
 * import, so sealing, node spawn, dynamic superops and handler emission are all
 * measured instead of the in-process `runVm` path.
 */

export interface StandalonePresetOptions {
  rounds?: number;
  iterations?: number;
  profile?: Parameters<typeof mesh.resolveMeshProfile>[1];
}

export interface StandalonePresetRow {
  preset: 'fast' | 'balanced' | 'hardened';
  kernel: string;
  packaging: 'literal';
  instructions: number;
  medianMs: number;
  nsPerOp: number;
  checksum: unknown;
}

export function standaloneBundle(
  preset: 'fast' | 'balanced' | 'hardened',
  seed = 1,
  profileOverride?: Parameters<typeof mesh.resolveMeshProfile>[1],
): string {
  const profile = mesh.resolveMeshProfile(preset, profileOverride);
  const chaosPlans = runtime.buildChaosPlans(
    seed,
    profile.chaos.engines.map((name) => runtime.chaosEngineIdFor(name)),
  );
  const program = compilePresetProgram(HOT_SOURCE, preset, seed, {
    profile,
    chaosPlans,
    dynamicSuperops: profile.dynamicSuperops,
  });
  if (preset === 'fast') {
    const code = runtime.emitStandaloneRuntime(program, {
      runtimeFnName: '__vmify_run',
      seed,
    });
    return `${code}\nexport { __vmify_run };`;
  }

  const analysis = runtime.analyzeProgram(program);
  const maps = isa.buildEngineMaps(seed);
  const physical = isa.remapProgramOpcodes(program, maps);
  const sealed = profile.seal ? runtime.sealProgramNodes(physical) : physical;
  const code = runtime.emitStandaloneRuntime(sealed, {
    runtimeFnName: '__vmify_run',
    maxCallDepth: DEFAULT_MAX_CALL_DEPTH,
    ...(profile.seal ? { maxResidentNodes: runtime.DEFAULT_MAX_RESIDENT_NODES } : {}),
    analysis,
    maps,
    chaosPlans,
    seed,
    ...(program.superops === undefined ? {} : { superops: program.superops }),
    ...(profile.handlerMba ? { handlerMba: true } : {}),
    ...(profile.mergedHandlers ? { mergedHandlers: true } : {}),
    ...(profile.keyBlinding ? { stringBlinding: profile.keyBlindingMode } : {}),
    ...(profile.asyncMeshHopping
      ? {
          asyncHops: {
            budget: profile.asyncHopBudget,
            seed,
            ...(profile.allowPreludeHop ? { allowPrelude: true } : {}),
          },
        }
      : {}),
    ...(profile.fiberInterleaving
      ? {
          fiber: {
            budget: profile.fiberSliceBudget,
            ratio: profile.decoyRatio,
            seed,
          },
        }
      : {}),
    ...(profile.runtimeSynthesis ? { runtimeSynthesis: true } : {}),
    ...(profile.tamperResponse === 'passive' ? {} : { tamper: profile.tamperResponse }),
  });
  return `${code}\nexport { __vmify_run };`;
}

export function measureStandalonePreset(
  preset: 'fast' | 'balanced' | 'hardened',
  seed = 1,
  options: StandalonePresetOptions = {},
): StandalonePresetRow[] {
  const rounds = options.rounds ?? 21;
  const iterations = options.iterations ?? 100_000;
  const profile = mesh.resolveMeshProfile(preset, options.profile);
  const chaosPlans = runtime.buildChaosPlans(
    seed,
    profile.chaos.engines.map((name) => runtime.chaosEngineIdFor(name)),
  );
  const bundle = standaloneBundle(preset, seed, options.profile);
  const program = compilePresetProgram(HOT_SOURCE, preset, seed, {
    profile,
    chaosPlans,
    dynamicSuperops: profile.dynamicSuperops,
  });
  const data = createArrayScanInput(iterations);
  const hopOptions = profile.asyncMeshHopping
    ? {
        asyncHops: {
          budget: profile.asyncHopBudget,
          seed,
          ...(profile.allowPreludeHop ? { allowPrelude: true } : {}),
        },
      }
    : {};
  const fiberOptions = profile.fiberInterleaving
    ? { fiber: { budget: profile.fiberSliceBudget, ratio: profile.decoyRatio, seed } }
    : {};
  const tamperOptions =
    profile.tamperResponse === 'passive' ? {} : { tamper: profile.tamperResponse };
  const hashCounters = new Uint32Array(256);
  const hashExpected = runtime.runVm(program, 1, [iterations, 0x811c9dc5], {
    counters: hashCounters,
    chaosPlans,
    ...hopOptions,
    ...fiberOptions,
    ...tamperOptions,
  });
  const scanCounters = new Uint32Array(256);
  const scanExpected = runtime.runVm(program, 2, [data], {
    counters: scanCounters,
    chaosPlans,
    ...hopOptions,
    ...fiberOptions,
    ...tamperOptions,
  });
  const expected = new Map<string, { checksum: unknown; instructions: number }>([
    [
      'k-int-hash',
      { checksum: hashExpected, instructions: runtime.totalInstructions(hashCounters) },
    ],
    [
      'k-array-scan',
      { checksum: scanExpected, instructions: runtime.totalInstructions(scanCounters) },
    ],
  ]);

  const dir = mkdtempSync(join(tmpdir(), 'vmify-standalone-'));
  try {
    const bundlePath = join(dir, 'bundle.mjs');
    const runnerPath = join(dir, 'runner.mjs');
    writeFileSync(bundlePath, bundle, 'utf8');
    writeFileSync(runnerPath, RUNNER, 'utf8');
    const stdout = execFileSync(
      process.execPath,
      [runnerPath, bundlePath, String(iterations), String(rounds)],
      { encoding: 'utf8', timeout: 180_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const rows = JSON.parse(stdout.trim()) as {
      kernel: string;
      medianMs: number;
      checksum: unknown;
    }[];
    return rows.map((row) => {
      const ref = expected.get(row.kernel)!;
      if (row.checksum !== ref.checksum) {
        throw new Error(
          `${row.kernel} checksum ${String(row.checksum)} != ${String(ref.checksum)}`,
        );
      }
      return {
        preset,
        kernel: row.kernel,
        packaging: 'literal' as const,
        instructions: ref.instructions,
        medianMs: row.medianMs,
        nsPerOp: (row.medianMs * 1_000_000) / ref.instructions,
        checksum: row.checksum,
      };
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface StandalonePairRow {
  preset: 'fast' | 'balanced' | 'hardened';
  kernel: string;
  onMs: number;
  offMs: number;
  speedup: number;
  checksum: unknown;
}

/**
 * Interleaves ON/OFF bundles in one process so thermal and JIT drift cancel.
 * `on` is the preset default; `off` disables dynamic superops only.
 */
export function measureStandalonePair(
  preset: 'fast' | 'balanced' | 'hardened',
  seed = 1,
  options: StandalonePresetOptions = {},
): StandalonePairRow[] {
  const rounds = options.rounds ?? 11;
  const iterations = options.iterations ?? 500_000;
  const profile = mesh.resolveMeshProfile(preset, options.profile);
  const chaosPlans = runtime.buildChaosPlans(
    seed,
    profile.chaos.engines.map((name) => runtime.chaosEngineIdFor(name)),
  );
  const onBundle = standaloneBundle(preset, seed, options.profile);
  const offBundle = standaloneBundle(preset, seed, {
    ...(options.profile ?? {}),
    dynamicSuperops: false,
  });
  const onProgram = compilePresetProgram(HOT_SOURCE, preset, seed, {
    profile,
    chaosPlans,
    dynamicSuperops: profile.dynamicSuperops,
  });
  const hopOptions = profile.asyncMeshHopping
    ? {
        asyncHops: {
          budget: profile.asyncHopBudget,
          seed,
          ...(profile.allowPreludeHop ? { allowPrelude: true } : {}),
        },
      }
    : {};
  const fiberOptions = profile.fiberInterleaving
    ? { fiber: { budget: profile.fiberSliceBudget, ratio: profile.decoyRatio, seed } }
    : {};
  const tamperOptions =
    profile.tamperResponse === 'passive' ? {} : { tamper: profile.tamperResponse };
  const expected = new Map<string, unknown>([
    [
      'k-int-hash',
      runtime.runVm(onProgram, 1, [iterations, 0x811c9dc5], {
        chaosPlans,
        ...hopOptions,
        ...fiberOptions,
        ...tamperOptions,
      }),
    ],
    [
      'k-array-scan',
      runtime.runVm(onProgram, 2, [createArrayScanInput(iterations)], {
        chaosPlans,
        ...hopOptions,
        ...fiberOptions,
        ...tamperOptions,
      }),
    ],
  ]);

  const dir = mkdtempSync(join(tmpdir(), 'vmify-standalone-pair-'));
  try {
    const onPath = join(dir, 'on.mjs');
    const offPath = join(dir, 'off.mjs');
    const runnerPath = join(dir, 'runner.mjs');
    writeFileSync(onPath, onBundle, 'utf8');
    writeFileSync(offPath, offBundle, 'utf8');
    writeFileSync(runnerPath, PAIR_RUNNER, 'utf8');
    const stdout = execFileSync(
      process.execPath,
      [runnerPath, onPath, offPath, String(iterations), String(rounds)],
      { encoding: 'utf8', timeout: 180_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const rows = JSON.parse(stdout.trim()) as {
      kernel: string;
      onMs: number;
      offMs: number;
      onChecksum: unknown;
      offChecksum: unknown;
    }[];
    return rows.map((row) => {
      if (row.onChecksum !== expected.get(row.kernel) || row.offChecksum !== expected.get(row.kernel)) {
        throw new Error(`${row.kernel} checksum mismatch between bundles`);
      }
      return {
        preset,
        kernel: row.kernel,
        onMs: row.onMs,
        offMs: row.offMs,
        speedup: row.offMs / row.onMs,
        checksum: row.onChecksum,
      };
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const RUNNER = `
import { pathToFileURL } from 'node:url';

const bundlePath = process.argv[2];
const iterations = Number(process.argv[3]);
const rounds = Number(process.argv[4]);
const { __vmify_run } = await import(pathToFileURL(bundlePath).href);

function scanData(length) {
  const data = new Int32Array(length);
  let x = 123456789;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    data[i] = x | 0;
  }
  return data;
}

const kernels = [
  { kernel: 'k-int-hash', id: 1, args: [iterations, 0x811c9dc5 | 0] },
  { kernel: 'k-array-scan', id: 2, args: [scanData(iterations)] },
];

const rows = [];
for (const kernel of kernels) {
  let checksum;
  for (let i = 0; i < 3; i++) checksum = __vmify_run(kernel.id, kernel.args, void 0, {});
  const samples = [];
  for (let i = 0; i < rounds; i++) {
    const start = performance.now();
    __vmify_run(kernel.id, kernel.args, void 0, {});
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  rows.push({
    kernel: kernel.kernel,
    medianMs: samples[Math.floor(samples.length / 2)],
    checksum,
  });
}
console.log(JSON.stringify(rows));
`;

const PAIR_RUNNER = `
import { pathToFileURL } from 'node:url';

const onPath = process.argv[2];
const offPath = process.argv[3];
const iterations = Number(process.argv[4]);
const rounds = Number(process.argv[5]);
const on = (await import(pathToFileURL(onPath).href)).__vmify_run;
const off = (await import(pathToFileURL(offPath).href)).__vmify_run;

function scanData(length) {
  const data = new Int32Array(length);
  let x = 123456789;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    data[i] = x | 0;
  }
  return data;
}

const kernels = [
  { kernel: 'k-int-hash', id: 1, args: [iterations, 0x811c9dc5 | 0] },
  { kernel: 'k-array-scan', id: 2, args: [scanData(iterations)] },
];

const median = (samples) => {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

const rows = [];
for (const kernel of kernels) {
  const callOn = () => on(kernel.id, kernel.args, void 0, {});
  const callOff = () => off(kernel.id, kernel.args, void 0, {});
  for (let i = 0; i < 3; i++) { callOn(); callOff(); }
  const onSamples = [];
  const offSamples = [];
  for (let r = 0; r < rounds; r++) {
    const order = r % 2 === 0 ? [callOn, callOff] : [callOff, callOn];
    for (const call of order) {
      const start = performance.now();
      call();
      const elapsed = performance.now() - start;
      if (call === callOn) onSamples.push(elapsed);
      else offSamples.push(elapsed);
    }
  }
  rows.push({
    kernel: kernel.kernel,
    onMs: median(onSamples),
    offMs: median(offSamples),
    onChecksum: callOn(),
    offChecksum: callOff(),
  });
}
console.log(JSON.stringify(rows));
`;
