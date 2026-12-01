import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { runtime } from '@vmify/core';
import { createArrayScanInput, kernelArrayScan, kernelBranchFsm, kernelIntHash } from './kernels.js';
import { median, runBenchmark } from './runner.js';

/**
 * G-1 dispatcher spike: hand-assembled bytecode for the official kernels.
 *
 * Every kernel is emitted twice from one source: plain lowering, and the same
 * lowering with fused superoperators, so the gate can compare before/after on
 * identical semantics (`checksum` must match native for both).
 */

const ITERATIONS = 100_000;
const FSM_TRANSITIONS = 50_000;
const COUNTER_SLOTS = 64;

function buildIntHash(fused: boolean): runtime.VmFunction {
  const ITER = 0;
  const SEED = 1;
  const H = 2;
  const I = 3;
  const MUL_C = 4;
  const IMUL_C = 5;
  const C16 = 6;
  const C7 = 7;
  const C25 = 8;
  const ONE = 9;
  const ZERO = 10;
  const T0 = 11;
  const T1 = 12;

  const a = new runtime.Assembler(13);
  a.loadConst(ZERO, 0);
  a.loadConst(ONE, 1);
  a.loadConst(MUL_C, 2654435761);
  a.loadConst(IMUL_C, 0x01000193);
  a.loadConst(C16, 16);
  a.loadConst(C7, 7);
  a.loadConst(C25, 25);
  a.bin('BIT_OR', H, SEED, ZERO);
  a.loadConst(I, 0);

  const loop = a.label();
  const exit = a.label();
  a.place(loop);
  if (fused) {
    a.jlt(I, ITER, exit);
  } else {
    a.bin('LT', T0, I, ITER);
    a.jumpIfFalse(T0, exit);
  }
  a.bin('MUL_I32', T0, I, MUL_C);
  a.bin('BIT_XOR', H, H, T0);
  a.bin('IMUL32', H, H, IMUL_C);
  if (fused) {
    a.xorUshr(H, C16);
  } else {
    a.bin('USHR', T0, H, C16);
    a.bin('BIT_XOR', H, H, T0);
  }
  if (fused) {
    a.rotl(H, C7);
  } else {
    a.bin('SHL', T0, H, C7);
    a.bin('USHR', T1, H, C25);
    a.bin('BIT_OR', H, T0, T1);
  }
  if (fused) {
    a.addJmp(I, ONE, loop);
  } else {
    a.bin('ADD_I32', I, I, ONE);
    a.jump(loop);
  }
  a.place(exit);
  a.bin('USHR', T0, H, ZERO);
  a.ret(T0);
  return a.finish();
}

function buildArrayScan(fused: boolean): runtime.VmFunction {
  const DATA = 0;
  const SUM = 1;
  const COUNT = 2;
  const I = 3;
  const LEN = 4;
  const V = 5;
  const T0 = 6;
  const T1 = 7;
  const ZERO = 8;
  const ONE = 9;
  const TWO = 10;

  const a = new runtime.Assembler(11);
  a.loadConst(ZERO, 0);
  a.loadConst(ONE, 1);
  a.loadConst(TWO, 2);
  a.loadConst(SUM, 0);
  a.loadConst(COUNT, 0);
  a.loadConst(I, 0);
  a.len(LEN, DATA);

  const loop = a.label();
  const exit = a.label();
  const odd = a.label();
  const nonPositive = a.label();
  const next = a.label();
  a.place(loop);
  if (fused) {
    a.jlt(I, LEN, exit);
  } else {
    a.bin('LT', T0, I, LEN);
    a.jumpIfFalse(T0, exit);
  }
  a.loadIdx(V, DATA, I);
  if (fused) {
    a.jbitnz(V, ONE, odd);
  } else {
    a.bin('BIT_AND', T0, V, ONE);
    a.bin('SEQ', T1, T0, ZERO);
    a.jumpIfFalse(T1, odd);
  }
  a.bin('ADD_I32', SUM, SUM, V);
  a.bin('ADD_I32', COUNT, COUNT, ONE);
  a.jump(next);
  a.place(odd);
  if (fused) {
    a.jgt(V, ZERO, nonPositive);
  } else {
    a.bin('GT', T1, V, ZERO);
    a.jumpIfFalse(T1, nonPositive);
  }
  a.bin('SHR', T0, V, TWO);
  a.bin('SUB_I32', SUM, SUM, T0);
  a.jump(next);
  a.place(nonPositive);
  a.bin('BIT_XOR', SUM, SUM, V);
  a.place(next);
  if (fused) {
    a.addJmp(I, ONE, loop);
  } else {
    a.bin('ADD_I32', I, I, ONE);
    a.jump(loop);
  }
  a.place(exit);
  a.bin('BIT_XOR', T0, SUM, COUNT);
  a.bin('USHR', T1, T0, ZERO);
  a.ret(T1);
  return a.finish();
}

function buildBranchFsm(fused: boolean): runtime.VmFunction {
  const N = 0;
  const SEED = 1;
  const STATE = 2;
  const ACC = 3;
  const I = 4;
  const TOKEN = 5;
  const T0 = 6;
  const T1 = 7;
  const C7 = 8;
  const C0 = 9;
  const C1 = 10;
  const C2 = 11;
  const C3 = 12;
  const C4 = 13;
  const C5 = 14;
  const C6 = 15;
  const C55AA = 16;
  const C17 = 17;
  const C9 = 18;
  const C13 = 19;
  const C31 = 20;
  const C255 = 21;

  const a = new runtime.Assembler(22);
  a.loadConst(C0, 0);
  a.loadConst(C1, 1);
  a.loadConst(C2, 2);
  a.loadConst(C3, 3);
  a.loadConst(C4, 4);
  a.loadConst(C5, 5);
  a.loadConst(C6, 6);
  a.loadConst(C7, 7);
  a.loadConst(C55AA, 0x55aa);
  a.loadConst(C17, 17);
  a.loadConst(C9, 9);
  a.loadConst(C13, 13);
  a.loadConst(C31, 31);
  a.loadConst(C255, 255);
  a.bin('BIT_OR', ACC, SEED, C0);
  a.loadConst(STATE, 0);

  const loop = a.label();
  const exit = a.label();
  const next = a.label();
  const st1 = a.label();
  const st2 = a.label();
  const st3 = a.label();
  const s0a = a.label();
  const s0b = a.label();
  const s1a = a.label();
  const s2a = a.label();
  const s2b = a.label();
  const s2hit = a.label();
  const s3b = a.label();

  a.place(loop);
  if (fused) {
    a.jlt(I, N, exit);
  } else {
    a.bin('LT', T0, I, N);
    a.jumpIfFalse(T0, exit);
  }
  a.bin('BIT_XOR', TOKEN, ACC, I);
  a.bin('BIT_AND', TOKEN, TOKEN, C7);

  if (fused) {
    a.jseq(STATE, C0, st1);
  } else {
    a.bin('SEQ', T0, STATE, C0);
    a.jumpIfFalse(T0, st1);
  }
  if (fused) {
    a.jlt(TOKEN, C3, s0a);
  } else {
    a.bin('LT', T0, TOKEN, C3);
    a.jumpIfFalse(T0, s0a);
  }
  a.bin('ADD_I32', ACC, ACC, C17);
  a.move(STATE, C1);
  a.jump(next);
  a.place(s0a);
  if (fused) {
    a.jlt(TOKEN, C6, s0b);
  } else {
    a.bin('LT', T0, TOKEN, C6);
    a.jumpIfFalse(T0, s0b);
  }
  a.bin('BIT_XOR', ACC, ACC, C55AA);
  a.move(STATE, C2);
  a.jump(next);
  a.place(s0b);
  a.bin('SUB_I32', ACC, ACC, C9);
  a.move(STATE, C3);
  a.jump(next);

  a.place(st1);
  if (fused) {
    a.jseq(STATE, C1, st2);
  } else {
    a.bin('SEQ', T0, STATE, C1);
    a.jumpIfFalse(T0, st2);
  }
  if (fused) {
    a.jbitnz(TOKEN, C1, s1a);
  } else {
    a.bin('BIT_AND', T0, TOKEN, C1);
    a.bin('SEQ', T0, T0, C0);
    a.jumpIfFalse(T0, s1a);
  }
  a.bin('SHL', T0, ACC, C3);
  a.bin('BIT_XOR', ACC, T0, TOKEN);
  a.move(STATE, C2);
  a.jump(next);
  a.place(s1a);
  a.bin('BIT_AND', T0, I, C255);
  a.bin('ADD_I32', ACC, ACC, T0);
  a.move(STATE, C0);
  a.jump(next);

  a.place(st2);
  if (fused) {
    a.jseq(STATE, C2, st3);
  } else {
    a.bin('SEQ', T0, STATE, C2);
    a.jumpIfFalse(T0, st3);
  }
  if (fused) {
    a.jseq(TOKEN, C0, s2a);
  } else {
    a.bin('SEQ', T0, TOKEN, C0);
    a.jumpIfFalse(T0, s2a);
  }
  a.jump(s2hit);
  a.place(s2a);
  if (fused) {
    a.jseq(TOKEN, C7, s2b);
  } else {
    a.bin('SEQ', T0, TOKEN, C7);
    a.jumpIfFalse(T0, s2b);
  }
  a.place(s2hit);
  a.bin('USHR', T0, ACC, C5);
  a.bin('BIT_XOR', ACC, ACC, T0);
  a.move(STATE, C3);
  a.jump(next);
  a.place(s2b);
  a.bin('ADD_I32', ACC, ACC, C31);
  a.move(STATE, C1);
  a.jump(next);

  a.place(st3);
  if (fused) {
    a.jgt(TOKEN, C4, s3b);
  } else {
    a.bin('GT', T0, TOKEN, C4);
    a.jumpIfFalse(T0, s3b);
  }
  a.bin('SUB_I32', ACC, ACC, C13);
  a.move(STATE, C0);
  a.jump(next);
  a.place(s3b);
  a.bin('MUL_I32', T0, I, C3);
  a.bin('BIT_XOR', ACC, ACC, T0);
  a.move(STATE, C2);

  a.place(next);
  if (fused) {
    a.addJmp(I, C1, loop);
  } else {
    a.bin('ADD_I32', I, I, C1);
    a.jump(loop);
  }
  a.place(exit);
  a.bin('BIT_XOR', T0, ACC, STATE);
  a.bin('USHR', T1, T0, C0);
  a.ret(T1);
  return a.finish();
}

/** Loop body with no array traffic: isolates decode + dispatch + slot traffic. */
function buildDispatchFloor(fused: boolean): runtime.VmFunction {
  const N = 0;
  const I = 1;
  const ONE = 2;
  const T = 3;

  const a = new runtime.Assembler(4);
  a.loadConst(ONE, 1);
  a.loadConst(I, 0);
  const loop = a.label();
  const exit = a.label();
  a.place(loop);
  if (fused) {
    a.jlt(I, N, exit);
    a.addJmp(I, ONE, loop);
  } else {
    a.bin('LT', T, I, N);
    a.jumpIfFalse(T, exit);
    a.bin('ADD_I32', I, I, ONE);
    a.jump(loop);
  }
  a.place(exit);
  a.ret(I);
  return a.finish();
}

/** Same loop plus one indexed load: adds the key/index cost on top of dispatch. */
function buildIndexedFloor(): runtime.VmFunction {
  const DATA = 0;
  const SUM = 1;
  const I = 2;
  const LEN = 3;
  const T = 4;
  const ONE = 5;

  const a = new runtime.Assembler(6);
  a.loadConst(ONE, 1);
  a.loadConst(SUM, 0);
  a.loadConst(I, 0);
  a.len(LEN, DATA);
  const loop = a.label();
  const exit = a.label();
  a.place(loop);
  a.bin('LT', T, I, LEN);
  a.jumpIfFalse(T, exit);
  a.loadIdx(T, DATA, I);
  a.bin('ADD_I32', SUM, SUM, T);
  a.bin('ADD_I32', I, I, ONE);
  a.jump(loop);
  a.place(exit);
  a.ret(SUM);
  return a.finish();
}

/** Recursive probe used to exercise the heap call stack guard. */
function buildDepthProbe(): runtime.VmFunction {
  const N = 0;
  const ONE = 1;
  const ZERO = 2;
  const T = 3;
  const R = 4;

  const a = new runtime.Assembler(5);
  a.loadConst(ONE, 1);
  a.loadConst(ZERO, 0);
  const base = a.label();
  a.bin('GT', T, N, ZERO);
  a.jumpIfFalse(T, base);
  a.bin('SUB_I32', T, N, ONE);
  a.call(R, 0, 1, T);
  a.bin('ADD_I32', R, R, ONE);
  a.ret(R);
  a.place(base);
  a.ret(ZERO);
  return a.finish();
}

export interface DispatcherRow {
  kernel: string;
  nativeMedianMs: number;
  baseMedianMs: number;
  baseRatio: number;
  fusedMedianMs: number;
  fusedRatio: number;
  fusedSpeedup: number;
  checksum: number;
  checksumMatches: boolean;
  baseInstructions: number;
  fusedInstructions: number;
}

export interface FloorRow {
  program: string;
  instructionsPerIteration: number;
  medianMs: number;
  nsPerInstruction: number;
}

export interface DispatcherSpikeReport {
  node: string;
  rows: DispatcherRow[];
  floor: FloorRow[];
  depthGuard: { maxCallDepth: number; okDepth: number; threwAt: number };
}

function countInstructions(program: runtime.VmProgram, args: readonly unknown[]): number {
  const counters = new Uint32Array(COUNTER_SLOTS);
  runtime.runVm(program, 0, args, { counters });
  return runtime.totalInstructions(counters);
}

/**
 * Times variants round-robin instead of one variant after another, so machine
 * drift and GC land on every variant rather than on whichever ran last.
 */
function measureInterleaved(runs: (() => unknown)[], warmup = 5, rounds = 15): number[] {
  for (let i = 0; i < warmup; i++) {
    for (const run of runs) run();
  }
  const samples: number[][] = runs.map(() => []);
  for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < runs.length; i++) {
      const start = performance.now();
      runs[i]!();
      samples[i]!.push(performance.now() - start);
    }
  }
  return samples.map((list) => median(list));
}

function measureFloor(
  name: string,
  fn: runtime.VmFunction,
  args: readonly unknown[],
  iterations: number,
): FloorRow {
  const program: runtime.VmProgram = { functions: [fn] };
  const instructions = countInstructions(program, args);
  const bench = runBenchmark(name, () => runtime.runVm(program, 0, args), {
    warmupRuns: 3,
    samples: 11,
  });
  return {
    program: name,
    instructionsPerIteration: instructions / iterations,
    medianMs: bench.medianMs,
    nsPerInstruction: (bench.medianMs * 1_000_000) / instructions,
  };
}

function probeDepthGuard(): DispatcherSpikeReport['depthGuard'] {
  const program: runtime.VmProgram = { functions: [buildDepthProbe()] };
  const maxCallDepth = 64;
  let okDepth = -1;
  let threwAt = -1;
  for (let depth = 0; depth <= maxCallDepth + 8; depth++) {
    try {
      runtime.runVm(program, 0, [depth], { maxCallDepth });
      okDepth = depth;
    } catch (err) {
      if (!(err instanceof RangeError)) throw err;
      threwAt = depth;
      break;
    }
  }
  return { maxCallDepth, okDepth, threwAt };
}

export { probeDepthGuard };

export interface SpikeKernel {
  name: string;
  args: readonly unknown[];
  native: () => number;
  baseProgram: runtime.VmProgram;
  fusedProgram: runtime.VmProgram;
}

/** Hand-assembled counterparts of the official kernels, with native oracles. */
export function buildSpikeKernels(): SpikeKernel[] {
  const data = createArrayScanInput();
  return [
    {
      name: 'k-int-hash',
      args: [ITERATIONS, 0x811c9dc5],
      native: () => kernelIntHash(),
      baseProgram: { functions: [buildIntHash(false)] },
      fusedProgram: { functions: [buildIntHash(true)] },
    },
    {
      name: 'k-array-scan',
      args: [data],
      native: () => kernelArrayScan(data),
      baseProgram: { functions: [buildArrayScan(false)] },
      fusedProgram: { functions: [buildArrayScan(true)] },
    },
    {
      name: 'k-branch-fsm',
      args: [FSM_TRANSITIONS, 0x13579bdf],
      native: () => kernelBranchFsm(),
      baseProgram: { functions: [buildBranchFsm(false)] },
      fusedProgram: { functions: [buildBranchFsm(true)] },
    },
  ];
}

export function getFloorPrograms(
  data: Int32Array,
): { name: string; fn: runtime.VmFunction; args: readonly unknown[]; iterations: number }[] {
  return [
    { name: 'floor-dispatch', fn: buildDispatchFloor(false), args: [ITERATIONS], iterations: ITERATIONS },
    { name: 'floor-dispatch-fused', fn: buildDispatchFloor(true), args: [ITERATIONS], iterations: ITERATIONS },
    { name: 'floor-indexed', fn: buildIndexedFloor(), args: [data], iterations: data.length },
  ];
}

export function runDispatcherSpike(): DispatcherSpikeReport {
  const data = createArrayScanInput();
  const rows: DispatcherRow[] = [];
  for (const item of buildSpikeKernels()) {
    const expected = item.native();
    const checksum = runtime.runVm(item.baseProgram, 0, item.args);
    const fusedChecksum = runtime.runVm(item.fusedProgram, 0, item.args);
    const baseInstructions = countInstructions(item.baseProgram, item.args);
    const fusedInstructions = countInstructions(item.fusedProgram, item.args);
    const [nativeMedianMs = 0, baseMedianMs = 0, fusedMedianMs = 0] = measureInterleaved([
      item.native,
      () => runtime.runVm(item.baseProgram, 0, item.args),
      () => runtime.runVm(item.fusedProgram, 0, item.args),
    ]);
    rows.push({
      kernel: item.name,
      nativeMedianMs,
      baseMedianMs,
      baseRatio: baseMedianMs / nativeMedianMs,
      fusedMedianMs,
      fusedRatio: fusedMedianMs / nativeMedianMs,
      fusedSpeedup: baseMedianMs / fusedMedianMs,
      checksum,
      checksumMatches: checksum === expected && fusedChecksum === expected,
      baseInstructions,
      fusedInstructions,
    });
  }

  return {
    node: process.version,
    rows,
    floor: getFloorPrograms(data).map((floor) =>
      measureFloor(floor.name, floor.fn, floor.args, floor.iterations),
    ),
    depthGuard: probeDepthGuard(),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = runDispatcherSpike();
  console.log(`=== G-1 Dispatcher Spike (${report.node}) ===`);
  console.table(
    report.rows.map((row) => ({
      kernel: row.kernel,
      nativeMs: row.nativeMedianMs.toFixed(4),
      baseMs: row.baseMedianMs.toFixed(4),
      baseRatio: `${row.baseRatio.toFixed(1)}x`,
      fusedMs: row.fusedMedianMs.toFixed(4),
      fusedRatio: `${row.fusedRatio.toFixed(1)}x`,
      fusedSpeedup: `${row.fusedSpeedup.toFixed(2)}x`,
      checksumOk: row.checksumMatches,
      baseOps: row.baseInstructions,
      fusedOps: row.fusedInstructions,
    })),
  );
  console.table(
    report.floor.map((row) => ({
      program: row.program,
      opsPerIteration: row.instructionsPerIteration.toFixed(2),
      medianMs: row.medianMs.toFixed(4),
      nsPerOp: row.nsPerInstruction.toFixed(1),
    })),
  );
  console.log('depth guard:', report.depthGuard);
}
