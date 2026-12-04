import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { emitRegisterRuntime } from '../src/arch/register/emitter.js';
import {
  compileMeshModule,
  compileModule,
  type MeshCompileOptions,
} from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import type { ModuleIR } from '../src/ir/types.js';
import { runRegisterPipeline } from '../src/pipeline/register.js';
import type { PipelineRecipe } from '../src/pipeline/presets.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';
import type { VmProgram } from '../src/runtime/types.js';
import { runVm } from '../src/runtime/vm.js';

/**
 * Phase 4 (`M4.1`) contract suite for `docs/RUNTIME_CONTRACT.md` §1.
 *
 * Every fixture runs four ways: native JS, single-node `runVm`, mesh `runVm`
 * and the emitted standalone runtime. `V2-5d` adds the v2 mesh/emitted pair with
 * async hops and fiber enabled, so the contract also covers the hardened path.
 */

const MESH: MeshCompileOptions = {
  nodeCount: 4,
  archetypes: true,
  engines: true,
  pi: true,
  integrity: true,
  seed: 1,
};

const V2_RECIPE: PipelineRecipe = {
  version: 'v2',
  nodeCount: 3,
  fuse: true,
  dynamicSuperops: false,
  slotPermutation: true,
  engines: true,
  chaos: false,
};

const V2_RUNTIME = {
  asyncHops: { budget: 8, seed: 1 },
  fiber: { budget: 64, ratio: 0.15, seed: 1 },
} as const;

type Runner = (sandbox: Record<string, unknown>) => unknown;
type EmittedRunner = (
  id: number,
  args: unknown[],
  thisValue: unknown,
  env?: unknown,
) => unknown;

interface Done {
  status: 'none' | 'fulfilled' | 'rejected';
  value?: unknown;
}

interface Snapshot {
  out: unknown;
  out2: unknown;
  log: string;
  threw: string | null;
  entryRejected: string | null;
  done: Done;
}

interface Fixture {
  readonly name: string;
  readonly code: string;
}

function lower(code: string) {
  const parsed = parseSync('contract.mjs', code, {
    sourceType: 'module',
    preserveParens: false,
  });
  if (parsed.errors.length > 0) throw new Error(`fixture does not parse: ${parsed.errors[0]?.message}`);
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function isPromise(value: unknown): value is Promise<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function describeThrown(error: unknown): string {
  return error instanceof Error ? error.constructor.name : `thrown:${typeof error}`;
}

/** Error messages are implementation wording; only the type is observable. */
function observe(value: unknown): unknown {
  return value instanceof Error ? `Error:${value.constructor.name}` : value;
}

function makeSandbox(): Record<string, unknown> {
  const sandbox = Object.create(globalThis) as Record<string, unknown>;
  sandbox.out = undefined;
  sandbox.out2 = undefined;
  sandbox.log = '';
  sandbox.__done = undefined;
  sandbox.mark = (tag: unknown) => {
    sandbox.log = `${String(sandbox.log)}${String(tag)}`;
  };
  sandbox.markA = () => {
    sandbox.log = `${String(sandbox.log)}A`;
  };
  sandbox.markB = () => {
    sandbox.log = `${String(sandbox.log)}B`;
  };
  return sandbox;
}

async function settleDone(value: unknown): Promise<Done> {
  if (!isPromise(value)) return { status: 'none' };
  try {
    return { status: 'fulfilled', value: observe(await value) };
  } catch (error) {
    return { status: 'rejected', value: describeThrown(error) };
  }
}

async function execute(run: Runner): Promise<Snapshot> {
  const sandbox = makeSandbox();
  let threw: string | null = null;
  let entryRejected: string | null = null;
  try {
    const result = run(sandbox);
    if (isPromise(result)) {
      try {
        await result;
      } catch (error) {
        entryRejected = describeThrown(error);
      }
    }
  } catch (error) {
    threw = describeThrown(error);
  }
  const done = await settleDone(sandbox.__done);
  return {
    out: observe(sandbox.out),
    out2: observe(sandbox.out2),
    log: String(sandbox.log),
    threw,
    entryRejected,
    done,
  };
}

function emit(program: VmProgram): EmittedRunner {
  const code = emitStandaloneRuntime(program, { runtimeFnName: '__contract_run' });
  const factory = new Function(`${code}\nreturn __contract_run;`) as () => EmittedRunner;
  return factory();
}

function emitV2(program: VmProgram): EmittedRunner {
  const code = emitRegisterRuntime(program, {
    runtimeFnName: '__contract_v2',
    seed: 1,
    ...V2_RUNTIME,
  });
  const factory = new Function(`${code}\nreturn __contract_v2;`) as () => EmittedRunner;
  return factory();
}

async function runCase(code: string): Promise<{
  native: Snapshot;
  vm: Snapshot;
  meshVm: Snapshot;
  emitted: Snapshot;
  v2Vm: Snapshot;
  v2Emitted: Snapshot;
  mesh: VmProgram;
}> {
  const module: ModuleIR = lower(code);
  const single = compileModule(module);
  const mesh = compileMeshModule(module, MESH);
  const runner = emit(mesh);
  const v2 = runRegisterPipeline(module, V2_RECIPE, {
    seed: 1,
    nodeCount: 3,
    slotPermutation: true,
    engines: true,
  }).compilation.program;
  const v2Runner = emitV2(v2);
  const native = await execute((sandbox) => {
    const run = new Function('__sandbox', `with (__sandbox) { ${code} }`);
    run(sandbox);
  });
  const vm = await execute((sandbox) => {
    runVm(single, 0, [], { globals: sandbox });
  });
  const meshVm = await execute((sandbox) => {
    runVm(mesh, 0, [], { globals: sandbox });
  });
  const emitted = await execute((sandbox) => {
    runner(0, [], undefined, sandbox);
  });
  const v2Vm = await execute((sandbox) => {
    runVm(v2, 0, [], {
      globals: sandbox,
      asyncHops: V2_RUNTIME.asyncHops,
      fiber: V2_RUNTIME.fiber,
    });
  });
  const v2Emitted = await execute((sandbox) => {
    v2Runner(0, [], undefined, sandbox);
  });
  return { native, vm, meshVm, emitted, v2Vm, v2Emitted, mesh };
}

async function expectParity(fixture: Fixture): Promise<void> {
  const { native, vm, meshVm, emitted, v2Vm, v2Emitted } = await runCase(fixture.code);
  expect(vm, `${fixture.name}: runVm diverged from native`).toEqual(native);
  expect(meshVm, `${fixture.name}: mesh runVm diverged from native`).toEqual(native);
  expect(emitted, `${fixture.name}: standalone diverged from native`).toEqual(native);
  expect(v2Vm, `${fixture.name}: v2 runVm diverged from native`).toEqual(native);
  expect(v2Emitted, `${fixture.name}: v2 standalone diverged from native`).toEqual(native);
}

// --- INV-T1: synchronous functions never yield -----------------------------

const T1_CASES: readonly Fixture[] = [
  {
    name: 'sync function inserts no microtask between queued reactions',
    code: `
      Promise.resolve().then(markA);
      function f() { mark("S"); }
      f();
      markB();
      __done = Promise.resolve().then(function () { mark("D"); });
    `,
  },
  {
    name: 'sync throw propagates as a synchronous exception',
    code: `
      function f() { throw new TypeError("boom"); }
      f();
    `,
  },
  {
    name: 'sync function does not await a fire-and-forget promise',
    code: `
      function f() { Promise.resolve().then(markA); mark("S"); out2 = "returned"; }
      out = f();
      __done = Promise.resolve().then(function () { mark("D"); });
    `,
  },
  {
    name: 'sync function ignores a handled rejection',
    code: `
      function f() { Promise.reject(new Error("ignored")).catch(markA); return 5; }
      out = f();
      __done = Promise.resolve().then(function () { mark("D"); });
    `,
  },
];

describe('contract harness baselines', () => {
  it('observes microtask order and settle state instead of vacuous parity', async () => {
    const t1 = await runCase(T1_CASES[0]!.code);
    expect(t1.native.log).toBe('SBAD');
    expect(t1.native.done).toEqual({ status: 'fulfilled', value: undefined });

    const t2 = await runCase(T2_CASES[1]!.code);
    expect({ out: t2.native.out, log: t2.native.log }).toEqual({ out: 'done', log: 'CF' });

    const t3 = await runCase(T3_CASES[1]!.code);
    expect(t3.native.log).toBe('PBARD');

    const t4 = await runCase(T4_CASES[3]!.code);
    expect(t4.native.log).toBe('ababD');
  });
});

describe('INV-T1: synchronous functions never yield', () => {
  for (const fixture of T1_CASES) {
    it(fixture.name, () => expectParity(fixture));
  }

  it('keeps a sync entry synchronous instead of returning a promise', () => {
    const program = compileModule(lower('function f() { return 1; } out = f();'));
    const sandbox = makeSandbox();
    const result = runVm(program, 0, [], { globals: sandbox });
    expect(isPromise(result)).toBe(false);
    expect(sandbox.out).toBe(1);
  });
});

// --- INV-T2: try/catch/finally and abrupt completion -----------------------

const T2_CASES: readonly Fixture[] = [
  {
    name: 'finally runs when a loop returns across a node boundary',
    code: `
      function f() {
        try {
          for (let i = 0; i < 8; i++) { if (i === 5) return "ret"; }
        } finally { mark("F"); }
        return "no";
      }
      out = f();
    `,
  },
  {
    name: 'catch then finally on the throw path',
    code: `
      function f() {
        try {
          for (let i = 0; i < 8; i++) { if (i === 5) throw new RangeError("b"); }
        } catch (e) { mark("C"); } finally { mark("F"); }
        return "done";
      }
      out = f();
    `,
  },
  {
    name: 'return in finally overrides a try return',
    code: `
      function f() { try { return 1; } finally { return 2; } }
      out = f();
    `,
  },
  {
    name: 'throw in finally overrides a try return',
    code: `
      function f() { try { return 1; } finally { throw new RangeError("x"); } }
      try { f(); } catch (e) { out = e.constructor.name; }
    `,
  },
  {
    name: 'nested finally blocks run inside out',
    code: `
      function f() {
        try { try { return 1; } finally { mark("i"); } }
        finally { mark("o"); }
      }
      out = f();
    `,
  },
  {
    name: 'async rejection runs catch and finally before settling',
    code: `
      async function f() {
        try { await Promise.reject("e"); }
        catch (e) { mark("C"); return e; }
        finally { mark("F"); }
      }
      __done = f().then(function (value) { out = value; mark("D"); });
    `,
  },
  {
    name: 'await in finally delays the return value',
    code: `
      async function f() {
        try { return 1; } finally { await null; mark("F"); }
      }
      __done = f().then(function (value) { out = value; });
    `,
  },
  {
    name: 'cross-node async throw reaches the caller catch',
    code: `
      async function f() {
        try { await null; throw new TypeError("x"); }
        catch (e) { await null; return e.constructor.name; }
      }
      __done = f().then(function (value) { out = value; });
    `,
  },
];

describe('INV-T2: try/catch/finally across mesh boundaries', () => {
  for (const fixture of T2_CASES) {
    it(fixture.name, () => expectParity(fixture));
  }

  it('actually crosses more than one mesh node in the boundary fixtures', () => {
    const program = compileMeshModule(lower(T2_CASES[0]!.code), MESH);
    expect(program.functions.some((fn) => (fn.nodes?.length ?? 1) > 1)).toBe(true);
  });
});

// --- INV-T3: the sync prefix before the first await ------------------------

const T3_CASES: readonly Fixture[] = [
  {
    name: 'sync prefix before await stays synchronous',
    code: `
      async function f() { mark("P"); await 0; mark("R"); }
      const p = f();
      mark("A");
      __done = p.then(function () { mark("D"); });
    `,
  },
  {
    name: 'await resumes after already queued microtasks',
    code: `
      Promise.resolve().then(markA);
      async function f() { mark("P"); await 0; mark("R"); }
      __done = f().then(function () { mark("D"); });
      markB();
    `,
  },
  {
    name: 'sequential awaits keep their queue order',
    code: `
      Promise.resolve().then(markA);
      async function f() { mark("P"); await 0; mark("R1"); await 0; mark("R2"); }
      __done = f().then(function () { mark("D"); });
      markB();
    `,
  },
  {
    name: 'async arrow shares the same prefix rule',
    code: `
      let f = async () => { mark("P"); await 0; mark("R"); };
      const p = f();
      mark("A");
      __done = p;
    `,
  },
  {
    name: 'top-level await body keeps its prelude synchronous',
    code: `
      __done = (async function () {
        out = "P";
        await 0;
        out2 = "R";
        mark("T");
      })();
      mark("A");
    `,
  },
];

describe('INV-T3: first-await boundary', () => {
  for (const fixture of T3_CASES) {
    it(fixture.name, () => expectParity(fixture));
  }
});

// --- INV-T4: concurrency and native callback re-entry ----------------------

const T4_CASES: readonly Fixture[] = [
  {
    name: 'native Array.map re-enters a sync VM callback',
    code: `
      function inc(x) { return x + 1; }
      out = [1, 2, 3].map(inc).join(",");
    `,
  },
  {
    name: 'native Array.sort re-enters a VM comparator',
    code: `
      function cmp(a, b) { return a - b; }
      out = [3, 1, 2].sort(cmp).join(",");
    `,
  },
  {
    name: 'Promise.all drives VM async functions through a native callback',
    code: `
      async function dbl(x) { await null; return x * 2; }
      __done = Promise.all([1, 2, 3].map(dbl)).then(function (xs) { out = xs.join(","); });
    `,
  },
  {
    name: 'concurrent VM async calls interleave in native order',
    code: `
      async function f(tag) { mark(tag); await null; mark(tag); }
      __done = Promise.all([f("a"), f("b")]).then(function () { mark("D"); });
    `,
  },
  {
    name: 'async recursion resumes each frame',
    code: `
      async function f(n) { if (n === 0) return 0; return 1 + (await f(n - 1)); }
      __done = f(5).then(function (value) { out = value; });
    `,
  },
  {
    name: 'Promise.all rejection keeps the rejection type',
    code: `
      async function bad() { await null; throw new RangeError("x"); }
      __done = Promise.all([bad()]).then(
        function () { out = "no"; },
        function (e) { out = e.constructor.name; },
      );
    `,
  },
  {
    name: 'concurrent awaits preserve per-call locals',
    code: `
      async function f(base) { await null; await null; return base + 1; }
      __done = Promise.all([f(1), f(10), f(100)]).then(function (xs) { out = xs.join(","); });
    `,
  },
];

describe('INV-T4: concurrency and callback re-entry', () => {
  for (const fixture of T4_CASES) {
    it(fixture.name, () => expectParity(fixture));
  }
});
