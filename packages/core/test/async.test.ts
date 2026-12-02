import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileModule } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { runtime } from '../src/index.js';

/**
 * Async differential harness: the snippet assigns `__done` to the promise that
 * covers its work, both sides await it, and the observable globals must match.
 *
 * `out` is written before the first `await`, `out2` after resumption, so a
 * snippet can prove the synchronous prefix stayed synchronous.
 */

interface Outcome {
  out: unknown;
  out2: unknown;
  log: unknown;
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
  sandbox.log = '';
  sandbox.__done = undefined;
  // Native callbacks keep microtask-ordering tests independent of the closure wrapper.
  sandbox.record = (value: unknown) => {
    sandbox.out2 = (value as number) * 10;
  };
  sandbox.markA = () => {
    sandbox.log = `${String(sandbox.log)}A`;
  };
  sandbox.markB = () => {
    sandbox.log = `${String(sandbox.log)}B`;
  };
  return sandbox;
}

function snapshot(sandbox: Record<string, unknown>, threw: string | null, done: unknown): Outcome {
  return { out: sandbox.out, out2: sandbox.out2, log: sandbox.log, done, threw };
}

async function vmOutcome(code: string): Promise<Outcome> {
  const sandbox = makeSandbox();
  try {
    const parsed = parseSync('case.mjs', code, { sourceType: 'module', preserveParens: false });
    if (parsed.errors.length > 0) throw new Error('fixture does not parse');
    const { module } = lowerProgram(parsed.program, { sourceType: 'module' });
    runtime.runVm(compileModule(module), 0, [], { globals: sandbox });
    const done = sandbox.__done === undefined ? undefined : await sandbox.__done;
    return snapshot(sandbox, null, done);
  } catch (error) {
    return snapshot(sandbox, errorName(error), undefined);
  }
}

async function nativeOutcome(code: string): Promise<Outcome> {
  const sandbox = makeSandbox();
  try {
    const runner = new Function('__sandbox', `with (__sandbox) { ${code} }`);
    runner(sandbox);
    const done = sandbox.__done === undefined ? undefined : await sandbox.__done;
    return snapshot(sandbox, null, done);
  } catch (error) {
    return snapshot(sandbox, errorName(error), undefined);
  }
}

const CORPUS: { name: string; code: string }[] = [
  {
    name: 'async function returns a value',
    code: 'async function f() { return 1; } __done = f();',
  },
  {
    name: 'await a plain value',
    code: 'async function f() { return await 2; } __done = f();',
  },
  {
    name: 'await a fulfilled native promise',
    code: 'async function f() { return await Promise.resolve(3); } __done = f();',
  },
  {
    name: 'returned promise is adopted',
    code: 'async function f() { return Promise.resolve(7); } __done = f();',
  },
  {
    name: 'async prefix stays synchronous',
    code: 'let log = ""; async function f() { out = log + "a"; await 0; out2 = log + "b"; } __done = f(); log = "c";',
  },
  {
    name: 'await resumes in microtask order',
    code: 'Promise.resolve().then(markA); async function f() { log += "S"; await 0; log += "R"; } __done = f(); markB();',
  },
  {
    name: 'await inside an expression',
    code: 'async function f() { return (await 1) + (await 2) * 3; } __done = f();',
  },
  {
    name: 'await in a loop',
    code: 'async function f() { for (let i = 0; i < 4; i++) { await null; out2 = (out2 ?? 0) + i; } } __done = f();',
  },
  {
    name: 'calls another async function',
    code: 'async function inner() { return 3; } async function outer() { return (await inner()) + 1; } __done = outer();',
  },
  {
    name: 'sequential awaits accumulate',
    code: 'async function f(n) { return n * 2; } async function main() { let total = 0; total += await f(1); total += await f(2); out2 = total; } __done = main();',
  },
  {
    name: 'async recursion',
    code: 'async function f(n) { if (n === 0) return 0; return 1 + (await f(n - 1)); } __done = f(4);',
  },
  {
    name: 'async closure called through a binding',
    code: 'let base = 4; async function f() { await null; return base + 1; } let g = f; __done = g();',
  },
  {
    name: 'async method keeps its receiver',
    code: 'let o = {}; async function f() { await null; return this.x; } o.m = f; o.x = 5; __done = o.m();',
  },
  {
    name: 'captured binding survives suspension',
    code: 'let base = 10; async function f() { await null; return base + 1; } __done = f();',
  },
  {
    name: 'await rejection is caught by try/catch',
    code: 'async function f() { try { await Promise.reject("e"); } catch (e) { return e; } } __done = f();',
  },
  {
    name: 'catch binding survives a later await',
    code: 'async function f() { try { await Promise.reject("e"); } catch (e) { await null; out2 = e; } } __done = f();',
  },
  {
    name: 'rejection crosses an async call boundary',
    code: 'async function boom() { throw new RangeError("r"); } async function f() { try { await boom(); } catch (e) { return e.constructor.name; } } __done = f();',
  },
  {
    name: 'finally runs with await on the return path',
    code: 'async function f() { try { return 1; } finally { await null; out2 = "fin"; } } __done = f();',
  },
  {
    name: 'finally runs while a rejection propagates',
    code: 'async function f() { try { await Promise.reject("x"); } finally { out2 = "fin"; } } __done = f();',
  },
  {
    name: 'await inside a finally on the rejection path',
    code: 'async function f() { try { await Promise.reject("x"); } finally { await null; out2 = "fin"; } } __done = f();',
  },
  {
    name: 'throw after await rejects the promise',
    code: 'async function f() { await null; throw new TypeError("boom"); } __done = f();',
  },
  {
    name: 'throw before await rejects instead of throwing',
    code: 'async function f() { throw 1; } __done = f();',
  },
  {
    name: 'then continues the returned promise',
    code: 'async function f() { await 1; return 2; } __done = f().then(record);',
  },
  {
    name: 'async arrow with a concise body',
    code: 'let f = async (x) => (await null) + x; __done = f(2);',
  },
  {
    name: 'async arrow captures an outer binding',
    code: 'let base = 5; let f = async () => { await null; return base; }; __done = f();',
  },
  {
    name: 'async arrow keeps the enclosing this',
    code: 'let o = { x: 7, m: function () { return (async () => { await null; return this.x; })(); } }; __done = o.m();',
  },
  {
    name: 'destructuring after await',
    code: 'async function f() { let { a } = await { a: 3 }; return a; } __done = f();',
  },
  {
    name: 'pattern parameter in an async function',
    code: 'async function f({ a = 2 } = {}) { await null; return a; } __done = f();',
  },
  {
    name: 'template with an awaited substitution',
    code: 'async function f() { return `a${await 2}b`; } __done = f();',
  },
  {
    name: 'async class method',
    code: 'class C { async m() { return await 4; } } const c = new C(); __done = c.m();',
  },
  {
    name: 'async class method keeps state on this',
    code: 'class C { constructor() { this.v = 1; } async add(n) { this.v += await n; return this.v; } } const c = new C(); __done = c.add(2);',
  },
  {
    name: 'async derived method calls super',
    code: 'class A { m() { return 1; } } class B extends A { async m() { return super.m() + 1; } } __done = new B().m();',
  },
  {
    name: 'async super method resolves through the parent',
    code: 'class A { async m() { return 1; } } class B extends A { async n() { return (await super.m()) + 1; } } __done = new B().n();',
  },
  {
    name: 'async function rest parameter',
    code: 'async function f(...xs) { await null; return xs.length; } __done = f(1, 2, 3);',
  },
  {
    name: 'async method with rest parameter',
    code: 'class C { async m(...xs) { return (await xs[0]) + xs.length; } } __done = new C().m(1, 2);',
  },
  {
    name: 'named async function expression awaits itself',
    code: 'const f = async function g(n) { return n <= 0 ? 1 : (await g(n - 1)) + 1; }; __done = f(2);',
  },
  {
    name: 'async switch resumes inside a case',
    code: 'async function f(x) { switch (x) { case 1: out = (await 1) + 1; break; default: out = 9; } } __done = f(1);',
  },
  {
    name: 'async call spread awaits the result',
    code: 'async function f(a, b) { await null; return a + b; } __done = f(...[1, 2]);',
  },
  {
    name: 'async method spread keeps this after resuming',
    code: 'class C { constructor() { this.n = 3; } async m(a) { await null; return this.n + a; } } __done = new C().m(...[4]);',
  },
  {
    name: 'async function arguments survive a suspension',
    code: 'async function f() { out = arguments.length; await null; return arguments.length + ":" + arguments[0]; } __done = f(1, 2);',
  },
  {
    name: 'for await over a sync array',
    code: 'async function f() { let s = 0; for await (const v of [1, 2, 3]) s += v; return s; } __done = f();',
  },
  {
    name: 'for await over a string',
    code: 'async function f() { let s = ""; for await (const c of "ab") s += c; return s; } __done = f();',
  },
  {
    name: 'for await over a set',
    code: 'async function f() { let s = 0; for await (const v of new Set([1, 2, 2])) s += v; return s; } __done = f();',
  },
  {
    name: 'for await awaits values from a sync iterator',
    code: 'async function f() { let s = 0; for await (const v of [Promise.resolve(1), 2]) s += v; return s; } __done = f();',
  },
  {
    name: 'for await over an async iterable',
    code: 'const it = { [Symbol.asyncIterator]: function () { let i = 0; return { next: function () { i++; return Promise.resolve(i <= 3 ? { value: i, done: false } : { value: undefined, done: true }); } }; } }; async function f() { let s = 0; for await (const v of it) s += v; return s; } __done = f();',
  },
  {
    name: 'for await accepts plain values from an async iterator',
    code: 'const it = { [Symbol.asyncIterator]: function () { let i = 0; return { next: function () { i++; return i <= 2 ? { value: i * 10, done: false } : { value: undefined, done: true }; } }; } }; async function f() { let s = 0; for await (const v of it) s += v; return s; } __done = f();',
  },
  {
    name: 'for await destructures the head',
    code: 'async function f() { let s = 0; for await (const [a, b] of [[1, 2], [3, 4]]) s += a + b; return s; } __done = f();',
  },
  {
    name: 'for await break',
    code: 'async function f() { let s = 0; for await (const v of [1, 2, 3]) { if (v === 2) break; s += v; } return s; } __done = f();',
  },
  {
    name: 'for await continue',
    code: 'async function f() { let s = 0; for await (const v of [1, 2, 3]) { if (v === 2) continue; s += v; } return s; } __done = f();',
  },
  {
    name: 'for await return leaves the function',
    code: 'async function f() { for await (const v of [1, 2, 3]) { if (v === 2) return v * 10; } return 0; } __done = f();',
  },
  {
    name: 'for await rejection reaches catch',
    code: 'const it = { [Symbol.asyncIterator]: function () { return { next: function () { return Promise.reject(new Error("x")); } }; } }; async function f() { try { for await (const v of it) { out2 = v; } return "no"; } catch (e) { return e.message; } } __done = f();',
  },
  {
    name: 'nested for await loops',
    code: 'async function f() { let s = 0; for await (const a of [1, 2]) for await (const b of [10, 20]) s += a + b; return s; } __done = f();',
  },
  {
    name: 'for await body awaits',
    code: 'async function f() { let s = 0; for await (const v of [1, 2]) { s += await Promise.resolve(v); } return s; } __done = f();',
  },
  {
    name: 'for await rejects a non-iterable',
    code: 'async function f() { try { for await (const v of { length: 1 }) { out2 = v; } return "no"; } catch (e) { return e.constructor.name; } } __done = f();',
  },
  {
    name: 'for await break closes a sync iterator',
    code: 'let log = []; async function f() { const it = { [Symbol.iterator]: function () { const o = { i: 0 }; o.next = function () { o.i++; return { value: o.i, done: false }; }; o.return = function () { log.push("r"); return {}; }; return o; } }; for await (const v of it) { break; } return log.join(","); } __done = f();',
  },
  {
    name: 'for await return awaits the async close',
    code: 'let log = []; async function f() { const it = { [Symbol.asyncIterator]: function () { return { next: function () { return Promise.resolve({ value: 1, done: false }); }, return: function () { log.push("r"); return Promise.resolve({}); } }; } }; for await (const v of it) { log.push(v); return log.join(","); } } __done = f();',
  },
  {
    name: 'for await body throw closes and swallows close errors',
    code: 'let log = []; async function f() { const it = { [Symbol.iterator]: function () { const o = { i: 0 }; o.next = function () { o.i++; return { value: o.i, done: false }; }; o.return = function () { log.push("r"); throw new Error("ret"); }; return o; } }; try { for await (const v of it) { throw new Error("b"); } } catch (e) { log.push("c:" + e.message); } return log.join(","); } __done = f();',
  },
  {
    name: 'for await next rejection does not close',
    code: 'let log = []; async function f() { const it = { [Symbol.asyncIterator]: function () { return { next: function () { return Promise.reject(new Error("n")); }, return: function () { log.push("r"); return Promise.resolve({}); } }; } }; try { for await (const v of it) {} } catch (e) { log.push("c"); } return log.join(","); } __done = f();',
  },
  {
    name: 'for await rejects a primitive close result',
    code: 'let log = []; async function f() { const it = { [Symbol.iterator]: function () { const o = { i: 0 }; o.next = function () { o.i++; return { value: o.i, done: false }; }; o.return = function () { log.push("r"); return 1; }; return o; } }; try { for await (const v of it) { break; } } catch (e) { log.push(e.constructor.name); } return log.join(","); } __done = f();',
  },
  {
    name: 'for await close rejection propagates',
    code: 'let log = []; async function f() { const it = { [Symbol.asyncIterator]: function () { return { next: function () { return Promise.resolve({ value: 1, done: false }); }, return: function () { log.push("r"); return Promise.reject(new Error("ret")); } }; } }; try { for await (const v of it) { break; } } catch (e) { log.push("c:" + e.message); } return log.join(","); } __done = f();',
  },
  {
    name: 'for await labeled continue closes the inner loop',
    code: 'let log = []; async function f() { const make = function () { return { [Symbol.iterator]: function () { const o = { i: 0 }; o.next = function () { o.i++; return { value: o.i, done: false }; }; o.return = function () { log.push("r"); return {}; }; return o; } }; }; outer: for (let i = 0; i < 2; i++) { for await (const v of make()) { continue outer; } } return log.join(","); } __done = f();',
  },
  {
    name: 'for await return in finally still awaits the close',
    code: 'async function f() { const it = { [Symbol.iterator]: function () { const o = { i: 0 }; o.next = function () { o.i++; return { value: o.i, done: false }; }; o.return = function () { out2 = (out2 || "") + "r"; return {}; }; return o; } }; for await (const v of it) { try { return 1; } finally { return 2; } } } __done = f();',
  },
];

describe('async differential: native vs lowered VM', () => {
  for (const fixture of CORPUS) {
    it(fixture.name, async () => {
      const expected = await nativeOutcome(fixture.code);
      const actual = await vmOutcome(fixture.code);
      expect(actual).toEqual(expected);
    });
  }

  it('marks only async functions as async', () => {
    const parsed = parseSync('case.mjs', 'async function f() { await 1; } function g() { return 1; }', {
      sourceType: 'module',
    });
    const { module } = lowerProgram(parsed.program, { sourceType: 'module' });
    const byName = new Map(module.functions.map((fn) => [fn.name, fn]));
    expect(byName.get('f')?.isAsync).toBe(true);
    expect(byName.get('g')?.isAsync).toBe(false);
    expect(byName.get('<module>')?.isAsync).toBe(false);
  });

  it('marks the module entry async for top-level await', () => {
    const parsed = parseSync('case.mjs', 'await 1;', { sourceType: 'module' });
    const { module } = lowerProgram(parsed.program, { sourceType: 'module' });
    expect(module.functions[0]?.isAsync).toBe(true);
  });

  it('marks the module entry async for top-level for await', () => {
    const parsed = parseSync('case.mjs', 'for await (const x of []) {}', { sourceType: 'module' });
    const { module } = lowerProgram(parsed.program, { sourceType: 'module' });
    expect(module.functions[0]?.isAsync).toBe(true);
  });
});
