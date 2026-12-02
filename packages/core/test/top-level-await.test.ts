import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileModule } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { runtime } from '../src/index.js';

/**
 * Top-level `await` differential harness.
 *
 * Lowering is module-only, so the native oracle is a real module loaded from a
 * data URL. Each snippet writes to `__tlaSandbox`, a plain object installed on
 * `globalThis` for the native run and injected as a VM global for the VM run.
 * The VM entry function becomes async, so `runVm` returns a promise to await.
 */

const SANDBOX_KEY = '__tlaSandbox';
let sequence = 0;

interface Outcome {
  out: unknown;
  out2: unknown;
  log: unknown;
  threw: string | null;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.constructor.name : `thrown:${typeof error}`;
}

function makeSandbox(): Record<string, unknown> {
  const sandbox: Record<string, unknown> = {
    out: undefined,
    out2: undefined,
    log: '',
  };
  // A native callback: keeps ordering independent of the closure wrapper.
  sandbox.markT = () => {
    sandbox.log = `${String(sandbox.log)}t`;
  };
  return sandbox;
}

function snapshot(sandbox: Record<string, unknown>, threw: string | null): Outcome {
  return { out: sandbox.out, out2: sandbox.out2, log: sandbox.log, threw };
}

async function nativeOutcome(code: string): Promise<Outcome> {
  const sandbox = makeSandbox();
  const globals = globalThis as unknown as Record<string, unknown>;
  globals[SANDBOX_KEY] = sandbox;
  let threw: string | null = null;
  try {
    const source = `${code}\n//#${String(++sequence)}`;
    await import(`data:text/javascript,${encodeURIComponent(source)}`);
  } catch (error) {
    threw = errorName(error);
  } finally {
    delete globals[SANDBOX_KEY];
  }
  return snapshot(sandbox, threw);
}

async function vmOutcome(code: string): Promise<Outcome> {
  const sandbox = makeSandbox();
  let threw: string | null = null;
  try {
    const globals = Object.assign(Object.create(globalThis), {
      [SANDBOX_KEY]: sandbox,
    }) as Record<string, unknown>;
    const parsed = parseSync('case.mjs', code, { sourceType: 'module', preserveParens: false });
    if (parsed.errors.length > 0) throw new Error('fixture does not parse');
    const { module } = lowerProgram(parsed.program, { sourceType: 'module' });
    const result = runtime.runVm(compileModule(module), 0, [], { globals });
    if (result instanceof Promise) await result;
  } catch (error) {
    threw = errorName(error);
  }
  return snapshot(sandbox, threw);
}

const CORPUS: { name: string; code: string }[] = [
  {
    name: 'awaits a value before writing out',
    code: '__tlaSandbox.out = await Promise.resolve(1);',
  },
  {
    name: 'awaited value feeds later work',
    code: 'const v = await Promise.resolve(2); __tlaSandbox.out = v * 3;',
  },
  {
    name: 'two sequential awaits',
    code: 'const a = await 2; const b = await Promise.resolve(3); __tlaSandbox.out = a + b;',
  },
  {
    name: 'code after the await still runs',
    code: '__tlaSandbox.out = "a"; await 0; __tlaSandbox.out += "b";',
  },
  {
    name: 'microtask order matches native modules',
    code: '__tlaSandbox.log = ""; Promise.resolve().then(__tlaSandbox.markT); __tlaSandbox.log += "s"; await 0; __tlaSandbox.log += "a"; __tlaSandbox.out = __tlaSandbox.log;',
  },
  {
    name: 'top-level for await over a sync iterable',
    code: 'let s = 0; for await (const v of [1, 2, 3]) s += v; __tlaSandbox.out = s;',
  },
  {
    name: 'top-level for await over an async iterable',
    code: 'const it = { [Symbol.asyncIterator]: function () { let i = 0; return { next: function () { i++; return Promise.resolve(i <= 2 ? { value: i, done: false } : { value: undefined, done: true }); } }; } }; let s = 0; for await (const v of it) s += v; __tlaSandbox.out = s;',
  },
  {
    name: 'top-level await tries before the first suspension',
    code: 'try { __tlaSandbox.out = await Promise.resolve("ok"); } catch (e) { __tlaSandbox.out2 = "caught"; }',
  },
  {
    name: 'top-level await rejection rejects the module',
    code: 'await Promise.reject(new Error("boom"));',
  },
  {
    name: 'top-level await rejection stays catchable',
    code: 'try { await Promise.reject(new TypeError("t")); } catch (e) { __tlaSandbox.out = e.constructor.name; }',
  },
];

describe('top-level await: native module vs lowered VM', () => {
  for (const fixture of CORPUS) {
    it(fixture.name, async () => {
      const expected = await nativeOutcome(fixture.code);
      const actual = await vmOutcome(fixture.code);
      expect(actual).toEqual(expected);
    });
  }
});
