import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileMeshModule, type MeshCompileOptions } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';
import {
  createFiberState,
  isFiberSafePoint,
  runFiberSlice,
} from '../src/runtime/fiber.js';
import { runVm } from '../src/runtime/vm.js';
import type {
  FiberPolicy,
  FiberSliceInfo,
  VmFunction,
  VmProgram,
} from '../src/runtime/types.js';

/**
 * `M4.3` sync cooperative fiber. Slices are synchronous and must not alter
 * values, exceptions or `finally` logs; accounting must match between `runVm`
 * and the standalone emitter.
 */

const MESH: MeshCompileOptions = {
  nodeCount: 4,
  archetypes: true,
  engines: true,
  pi: true,
  integrity: true,
  seed: 1,
};

const POLICY: FiberPolicy = { budget: 32, ratio: 0.35, seed: 1 };

interface SliceTotals extends FiberSliceInfo {
  slices: number;
}

function lower(code: string) {
  const parsed = parseSync('fiber.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) {
    throw new Error(`fixture does not parse: ${parsed.errors[0]?.message}`);
  }
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function compile(code: string): VmProgram {
  return compileMeshModule(lower(code), MESH);
}

function makeSandbox(): Record<string, unknown> {
  const sandbox = Object.create(globalThis) as Record<string, unknown>;
  sandbox.out = undefined;
  sandbox.log = '';
  sandbox.__done = undefined;
  sandbox.mark = (tag: unknown) => {
    sandbox.log = `${String(sandbox.log)}${String(tag)}`;
  };
  return sandbox;
}

interface Outcome {
  out: unknown;
  log: string;
  totals: SliceTotals;
}

function summarize(slices: readonly FiberSliceInfo[]): SliceTotals {
  return slices.reduce<SliceTotals>(
    (acc, slice) => ({
      slices: acc.slices + 1,
      business: acc.business + slice.business,
      maintenance: acc.maintenance + slice.maintenance,
      decoy: acc.decoy + slice.decoy,
    }),
    { slices: 0, business: 0, maintenance: 0, decoy: 0 },
  );
}

function nativeOutcome(code: string): Outcome {
  const sandbox = makeSandbox();
  const run = new Function('__sandbox', `with (__sandbox) { ${code} }`);
  run(sandbox);
  return {
    out: sandbox.out,
    log: String(sandbox.log),
    totals: summarize([]),
  };
}

function vmOutcome(program: VmProgram, fiber?: FiberPolicy): Outcome {
  const sandbox = makeSandbox();
  const slices: FiberSliceInfo[] = [];
  runVm(program, 0, [], {
    globals: sandbox,
    ...(fiber === undefined
      ? {}
      : { fiber, onFiberSlice: (slice: FiberSliceInfo) => slices.push(slice) }),
  });
  return {
    out: sandbox.out,
    log: String(sandbox.log),
    totals: summarize(slices),
  };
}

interface EmittedRunner {
  (id: number, args: unknown[], thisValue: unknown, env?: unknown): unknown;
  fiberStats: () => FiberSliceInfo;
}

function emit(program: VmProgram, fiber?: FiberPolicy): EmittedRunner {
  const code = emitStandaloneRuntime(program, {
    runtimeFnName: '__fiber_run',
    ...(fiber === undefined ? {} : { fiber }),
  });
  const factory = new Function(`${code}\nreturn __fiber_run;`) as () => EmittedRunner;
  return factory();
}

const RECURSIVE = `
  function sum(n) {
    if (n <= 0) return 0;
    return sum(n - 1) + n;
  }
  out = sum(400);
`;

const FINALLY = `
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

const HOT_LOOP = `
  function loop(n) {
    let s = 0;
    for (let i = 0; i < n; i++) { s = (s + i) | 0; }
    return s;
  }
  out = loop(5000);
`;

describe('sync fiber interleaving (M4.3)', () => {
  it('preserves values and finally logs while slicing', () => {
    const program = compile(FINALLY);
    const expected = nativeOutcome(FINALLY);
    const actual = vmOutcome(program, POLICY);
    expect(actual.out).toBe(expected.out);
    expect(actual.log).toBe(expected.log);
    expect(actual.totals.slices).toBeGreaterThan(0);
    expect(actual.totals.business).toBeGreaterThan(0);
  });

  it('does not slice inside a hot loop', () => {
    const program = compile(HOT_LOOP);
    const expected = nativeOutcome(HOT_LOOP);
    const actual = vmOutcome(program, { budget: 32, ratio: 0.35, seed: 1 });
    expect(actual.out).toBe(expected.out);
    // A per-iteration safe point would produce thousands of slices; the loop
    // is contained in one node, so at most the entry/exit boundary can fire.
    expect(actual.totals.slices).toBeLessThanOrEqual(2);
  });

  it('runs a slice only after the business budget has elapsed', () => {
    const program = compile(RECURSIVE);
    const sandbox = makeSandbox();
    const slices: FiberSliceInfo[] = [];
    runVm(program, 0, [], {
      globals: sandbox,
      fiber: POLICY,
      onFiberSlice: (slice) => slices.push(slice),
    });
    expect(slices.length).toBeGreaterThan(1);
    for (const slice of slices) expect(slice.business).toBeGreaterThanOrEqual(POLICY.budget);
  });

  it('keeps the decoy share within the profile cap', () => {
    const program = compile(RECURSIVE);
    for (const ratio of [0.35, 0.15]) {
      const totals = vmOutcome(program, { budget: 32, ratio, seed: 1 }).totals;
      const share = totals.decoy / (totals.business + totals.maintenance + totals.decoy);
      expect(share).toBeGreaterThan(0);
      expect(share).toBeLessThanOrEqual(ratio);
    }
    const zero = vmOutcome(program, { budget: 32, ratio: 0, seed: 1 }).totals;
    expect(zero.decoy).toBe(0);
    expect(zero.maintenance).toBeGreaterThan(0);
  });

  it('is deterministic for a fixed seed and does not use Math.random', () => {
    const program = compile(RECURSIVE);
    const originalRandom = Math.random;
    Math.random = () => {
      throw new Error('fiber must not use Math.random');
    };
    try {
      const first = vmOutcome(program, POLICY);
      const second = vmOutcome(program, POLICY);
      expect(second.out).toBe(first.out);
      expect(second.totals).toEqual(first.totals);
      expect(vmOutcome(program, { ...POLICY, seed: 2 }).out).toBe(first.out);
    } finally {
      Math.random = originalRandom;
    }
  });

  it('does not queue microtasks on the sync path', () => {
    const program = compile(RECURSIVE);
    const original = globalThis.queueMicrotask;
    let calls = 0;
    globalThis.queueMicrotask = (callback: () => void) => {
      calls += 1;
      original(callback);
    };
    try {
      vmOutcome(program, POLICY);
    } finally {
      globalThis.queueMicrotask = original;
    }
    expect(calls).toBe(0);
  });

  it('leaves async frames to the M4.2 hop scheduler', async () => {
    const code = `
      async function walk(n) { if (n <= 0) return 0; return (await walk(n - 1)) + 1; }
      __done = walk(60);
    `;
    const program = compile(code);
    const sandbox = makeSandbox();
    let slices = 0;
    runVm(program, 0, [], {
      globals: sandbox,
      fiber: POLICY,
      onFiberSlice: () => {
        slices += 1;
      },
    });
    expect(await sandbox.__done).toBe(60);
    expect(slices).toBe(0);
  });

  it('skips safe points inside handler try ranges', () => {
    const fn = {
      code: new Uint16Array(0),
      consts: [],
      slotCount: 0,
      paramCount: 0,
      capturedSlots: [],
      blocks: [
        { id: 0, offset: 0 },
        { id: 1, offset: 10 },
      ],
      handlers: [{ tryStart: 0, tryEnd: 0, catchOffset: 0, catchSlot: null }],
    } as VmFunction;
    expect(isFiberSafePoint(fn, 0, 0)).toBe(false);
    expect(isFiberSafePoint(fn, 0, 10)).toBe(true);

    const node = {
      nodeId: 0,
      code: new Uint16Array(0),
      consts: [],
      blocks: [
        { id: 0, offset: 0 },
        { id: 1, offset: 10 },
      ],
      handlers: [{ tryStart: 0, tryEnd: 0, catchOffset: 0, catchSlot: null }],
    };
    const meshFn = { ...fn, nodes: [node] } as VmFunction;
    expect(isFiberSafePoint(meshFn, 0, 0)).toBe(false);
    expect(isFiberSafePoint(meshFn, 0, 10)).toBe(true);
  });

  it('accounts slices identically in runVm and the standalone emitter', () => {
    const program = compile(FINALLY);
    const vm = vmOutcome(program, POLICY);
    const runner = emit(program, POLICY);
    const sandbox = makeSandbox();
    runner(0, [], undefined, sandbox);
    const emitted = runner.fiberStats();
    expect(sandbox.out).toBe(vm.out);
    expect(sandbox.log).toBe(vm.log);
    expect(emitted.business).toBe(vm.totals.business);
    expect(emitted.maintenance).toBe(vm.totals.maintenance);
    expect(emitted.decoy).toBe(vm.totals.decoy);
  });

  it('leaves the emitted runtime unchanged when fiber is off', () => {
    const program = compile(RECURSIVE);
    const off = emitStandaloneRuntime(program, { runtimeFnName: '__fiber_run' });
    expect(off).not.toContain('fiberStats');
    expect(off).not.toContain('const _fs =');
    const runner = emit(program);
    const sandbox = makeSandbox();
    runner(0, [], undefined, sandbox);
    expect(sandbox.out).toBe(vmOutcome(program).out);
  });

  it('keeps decoy scratch work out of the reported result', () => {
    const state = createFiberState({ budget: 8, ratio: 0.35, seed: 1 });
    let seen = 0;
    for (let i = 0; i < 10; i++) {
      seen += runFiberSlice(state, 8, undefined);
    }
    expect(seen).toBe(80);
    expect(state.business).toBe(80);
    expect(state.decoy).toBeGreaterThan(0);
    expect(state.decoy).toBeLessThanOrEqual(Math.floor(80 * 0.35));
    expect(state.scratch).toHaveLength(16);
  });
});
