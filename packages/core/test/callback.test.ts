import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileModule } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { runtime } from '../src/index.js';

/**
 * Native callback differential harness: VM functions are real JS functions, so
 * array methods, promise reactions and timers call back into the VM. The sync
 * half mirrors the differential harness; the async half awaits `__done`.
 */

interface Outcome {
  out: unknown;
  out2: unknown;
  done: unknown;
  threw: string | null;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.constructor.name : `thrown:${typeof error}`;
}

function makeSandbox(): Record<string, unknown> {
  const sandbox = Object.create(globalThis) as Record<string, unknown>;
  sandbox.out = undefined;
  sandbox.out2 = undefined;
  sandbox.__done = undefined;
  return sandbox;
}

function parseAndCompile(code: string): runtime.VmProgram {
  const parsed = parseSync('case.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error('fixture does not parse');
  const { module } = lowerProgram(parsed.program, { sourceType: 'module' });
  return compileModule(module);
}

function syncNative(code: string): Outcome {
  const sandbox = makeSandbox();
  try {
    new Function('__sandbox', `with (__sandbox) { ${code} }`)(sandbox);
    return { out: sandbox.out, out2: sandbox.out2, done: undefined, threw: null };
  } catch (error) {
    return { out: sandbox.out, out2: sandbox.out2, done: undefined, threw: errorName(error) };
  }
}

function syncVm(code: string): Outcome {
  const sandbox = makeSandbox();
  try {
    runtime.runVm(parseAndCompile(code), 0, [], { globals: sandbox });
    return { out: sandbox.out, out2: sandbox.out2, done: undefined, threw: null };
  } catch (error) {
    return { out: sandbox.out, out2: sandbox.out2, done: undefined, threw: errorName(error) };
  }
}

async function asyncNative(code: string): Promise<Outcome> {
  const sandbox = makeSandbox();
  try {
    new Function('__sandbox', `with (__sandbox) { ${code} }`)(sandbox);
    const done = sandbox.__done === undefined ? undefined : await sandbox.__done;
    return { out: sandbox.out, out2: sandbox.out2, done, threw: null };
  } catch (error) {
    return { out: sandbox.out, out2: sandbox.out2, done: undefined, threw: errorName(error) };
  }
}

async function asyncVm(code: string): Promise<Outcome> {
  const sandbox = makeSandbox();
  try {
    const result = runtime.runVm(parseAndCompile(code), 0, [], { globals: sandbox });
    if (result instanceof Promise) await result;
    const done = sandbox.__done === undefined ? undefined : await sandbox.__done;
    return { out: sandbox.out, out2: sandbox.out2, done, threw: null };
  } catch (error) {
    return { out: sandbox.out, out2: sandbox.out2, done: undefined, threw: errorName(error) };
  }
}

const SYNC_CORPUS: { name: string; code: string }[] = [
  { name: 'array map callback', code: 'out = [1, 2, 3].map(function (x) { return x * 2; }).join(",");' },
  {
    name: 'array filter callback',
    code: 'out = [1, 2, 3, 4].filter(function (x) { return x % 2 === 0; }).join(",");',
  },
  { name: 'array reduce callback', code: 'out = [1, 2, 3].reduce(function (a, b) { return a + b; }, 0);' },
  { name: 'array sort comparator', code: 'out = [3, 1, 2].sort(function (a, b) { return a - b; }).join(",");' },
  { name: 'array forEach callback', code: 'let s = 0; [1, 2, 3].forEach(function (x) { s += x; }); out = s;' },
  {
    name: 'thisArg reaches the callback',
    code: 'out = [1].map(function () { return this.tag; }, { tag: "t" })[0];',
  },
  {
    name: 'bind and call and apply',
    code: 'const f = function (a, b) { return this.n + a + b; }; const g = f.bind({ n: 10 }); out = g(1, 2) + ":" + f.call({ n: 20 }, 1, 2) + ":" + f.apply({ n: 30 }, [1, 2]);',
  },
  {
    name: 'callback identity is stable',
    code: 'const f = function () {}; out = (f === f) + ":" + ([f].indexOf(f) >= 0) + ":" + typeof f;',
  },
  {
    name: 'callbacks survive native storage',
    code: 'const m = new Map(); m.set("f", function (x) { return x + 1; }); out = m.get("f")(1) + ":" + (m.get("f") === m.get("f"));',
  },
  {
    name: 'callback captures a cell',
    code: 'const k = 10; out = [1, 2].map(function (x) { return x + k; }).join(",");',
  },
  {
    name: 'callback receives arguments',
    code: 'out = [10].map(function () { return arguments.length; })[0];',
  },
  {
    name: 'callback receives value index and array',
    code: 'out = [5, 6].map(function (v, i, a) { return v + i + a.length; }).join(",");',
  },
  {
    name: 'nested map callbacks',
    code: 'out = [1, 2].map(function (x) { return [3].map(function (y) { return x * y; })[0]; }).join(",");',
  },
  {
    name: 'callback throw propagates',
    code: 'try { [1].map(function () { throw new Error("x"); }); } catch (e) { out = e.message; }',
  },
  {
    name: 'vm closure is typeof function',
    code: 'function f() {} out = typeof f + ":" + typeof (function () {});',
  },
];

const ASYNC_CORPUS: { name: string; code: string }[] = [
  {
    name: 'then callback returns a value',
    code: 'const f = function (x) { return x + 1; }; __done = Promise.resolve(1).then(f);',
  },
  {
    name: 'then callback can be async',
    code: 'const f = async function (x) { return (await x) + 1; }; __done = Promise.resolve(1).then(f);',
  },
  {
    name: 'then callback reads a captured cell',
    code: 'let n = 1; const f = function (x) { return x + n; }; n = 5; __done = Promise.resolve(10).then(f);',
  },
  {
    name: 'catch callback handles rejection',
    code: 'const f = function (e) { return "caught:" + e.message; }; __done = Promise.reject(new Error("z")).catch(f);',
  },
  {
    name: 'timer callback',
    code: 'const f = function () { return 7; }; __done = new Promise(function (resolve) { setTimeout(function () { resolve(f()); }, 0); });',
  },
  {
    name: 'mapped callbacks return promises',
    code: 'const f = function (x) { return Promise.resolve(x * 2); }; __done = Promise.all([1, 2].map(f));',
  },
  {
    name: 'async callback rejection propagates',
    code: 'const f = async function () { throw new Error("boom"); }; __done = Promise.resolve().then(f).catch(function (e) { return e.message; });',
  },
];

describe('native callbacks: native vs lowered VM', () => {
  for (const fixture of SYNC_CORPUS) {
    it(fixture.name, () => {
      expect(syncVm(fixture.code)).toEqual(syncNative(fixture.code));
    });
  }
  for (const fixture of ASYNC_CORPUS) {
    it(fixture.name, async () => {
      expect(await asyncVm(fixture.code)).toEqual(await asyncNative(fixture.code));
    });
  }
});
