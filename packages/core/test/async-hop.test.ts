import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileMeshModule, type MeshCompileOptions } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';
import { runVm } from '../src/runtime/vm.js';
import type { AsyncHopPolicy, VmProgram } from '../src/runtime/types.js';

/**
 * `M4.2` async mesh hopping. Hopping changes microtask interleaving by design,
 * so values and abrupt completion are compared against native while logs are
 * compared against the emitted runtime under the same policy.
 */

const MESH: MeshCompileOptions = {
  nodeCount: 4,
  archetypes: true,
  engines: true,
  pi: true,
  integrity: true,
  seed: 1,
};

const POLICY: AsyncHopPolicy = { budget: 8, seed: 1 };

interface Outcome {
  out: unknown;
  out2: unknown;
  log: string;
  threw: string | null;
  entryRejected: string | null;
  done: { status: 'none' | 'fulfilled' | 'rejected'; value?: unknown };
}

type EmittedRunner = (
  id: number,
  args: unknown[],
  thisValue: unknown,
  env?: unknown,
) => unknown;

function lower(code: string) {
  const parsed = parseSync('hop.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error(`fixture does not parse: ${parsed.errors[0]?.message}`);
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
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
  return sandbox;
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

function observe(value: unknown): unknown {
  return value instanceof Error ? `Error:${value.constructor.name}` : value;
}

async function settle(value: unknown): Promise<Outcome['done']> {
  if (!isPromise(value)) return { status: 'none' };
  try {
    return { status: 'fulfilled', value: observe(await value) };
  } catch (error) {
    return { status: 'rejected', value: describeThrown(error) };
  }
}

async function execute(run: (sandbox: Record<string, unknown>) => unknown): Promise<Outcome> {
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
  const done = await settle(sandbox.__done);
  return {
    out: observe(sandbox.out),
    out2: observe(sandbox.out2),
    log: String(sandbox.log),
    threw,
    entryRejected,
    done,
  };
}

function emit(program: VmProgram, hops?: AsyncHopPolicy): EmittedRunner {
  const code = emitStandaloneRuntime(program, {
    runtimeFnName: '__hop_run',
    ...(hops === undefined ? {} : { asyncHops: hops }),
  });
  const factory = new Function(`${code}\nreturn __hop_run;`) as () => EmittedRunner;
  return factory();
}

function withoutLog(outcome: Outcome): Omit<Outcome, 'log'> {
  const { log: _log, ...rest } = outcome;
  return rest;
}

async function nativeOutcome(code: string): Promise<Outcome> {
  return execute((sandbox) => {
    const run = new Function('__sandbox', `with (__sandbox) { ${code} }`);
    run(sandbox);
  });
}

async function runProgram(
  program: VmProgram,
  hops?: AsyncHopPolicy,
  onHop?: () => void,
): Promise<Outcome> {
  return execute((sandbox) => {
    runVm(program, 0, [], {
      globals: sandbox,
      ...(hops === undefined ? {} : { asyncHops: hops }),
      ...(onHop === undefined ? {} : { onAsyncHop: onHop }),
    });
  });
}

const AFTER_AWAIT = `
  async function f(x) {
    await null;
    let s = 0;
    for (let i = 0; i < 10; i++) { if (i === x) s += i; }
    return s;
  }
  __done = f(2);
`;

describe('async mesh hopping (M4.2)', () => {
  it('hops after the first await while preserving values', async () => {
    const program = compileMeshModule(lower(AFTER_AWAIT), MESH);
    let hops = 0;
    const actual = await runProgram(program, POLICY, () => {
      hops++;
    });
    expect(withoutLog(actual)).toEqual(withoutLog(await nativeOutcome(AFTER_AWAIT)));
    expect(hops).toBeGreaterThan(0);
  });

  it('never hops before the first await', async () => {
    const code = `
      async function f(x) {
        let s = 0;
        for (let i = 0; i < 10; i++) { if (i === x) s += i; }
        await null;
        return s;
      }
      __done = f(2);
    `;
    const program = compileMeshModule(lower(code), MESH);
    let hops = 0;
    const actual = await runProgram(program, POLICY, () => {
      hops++;
    });
    expect(withoutLog(actual)).toEqual(withoutLog(await nativeOutcome(code)));
    expect(hops).toBe(0);
  });

  it('never hops sync functions or calls without an async execution', async () => {
    const code = `
      function f(x) {
        let s = 0;
        for (let i = 0; i < 10; i++) { if (i === x) s += i; }
        return s;
      }
      out = f(2);
    `;
    const program = compileMeshModule(lower(code), MESH);
    let hops = 0;
    const actual = await runProgram(program, POLICY, () => {
      hops++;
    });
    expect(withoutLog(actual)).toEqual(withoutLog(await nativeOutcome(code)));
    expect(hops).toBe(0);
  });

  it('respects the per-call hop budget', async () => {
    const program = compileMeshModule(lower(AFTER_AWAIT), MESH);
    let hops = 0;
    const actual = await runProgram(program, { budget: 1, seed: 1 }, () => {
      hops++;
    });
    expect(withoutLog(actual)).toEqual(withoutLog(await nativeOutcome(AFTER_AWAIT)));
    expect(hops).toBe(1);
  });

  it('interleaves a microtask queued just before the jump', async () => {
    const code = `
      async function f() {
        await null;
        mark("P");
        Promise.resolve().then(markA);
        if (out === undefined) mark("Q"); else mark("X");
      }
      __done = f().then(function () { mark("D"); });
    `;
    const program = compileMeshModule(lower(code), MESH);
    const off = await runProgram(program);
    const on = await runProgram(program, POLICY);

    expect(off.log).toBe('PQAD');
    expect(on.log).toBe('PAQD');
    expect(withoutLog(on)).toEqual(withoutLog(off));
  });

  it('keeps runVm and standalone identical under the same policy', async () => {
    const program = compileMeshModule(lower(AFTER_AWAIT), MESH);
    const runner = emit(program, POLICY);
    const vm = await runProgram(program, POLICY);
    const emitted = await execute((sandbox) => {
      runner(0, [], undefined, sandbox);
    });
    expect(emitted).toEqual(vm);
  });

  it('keeps the emitted runtime identical when hopping is off', async () => {
    const program = compileMeshModule(lower(AFTER_AWAIT), MESH);
    const runner = emit(program);
    const vm = await runProgram(program);
    const emitted = await execute((sandbox) => {
      runner(0, [], undefined, sandbox);
    });
    expect(emitted).toEqual(vm);
  });
});
