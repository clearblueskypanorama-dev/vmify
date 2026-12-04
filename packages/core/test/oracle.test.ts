import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileModule } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { runOracle } from '../src/ir/oracle.js';
import { runVm } from '../src/runtime/vm.js';

/**
 * `V2-1` oracle differential: the same lowered module runs through the legacy
 * register VM and the direct ModuleIR interpreter; observable results and error
 * constructors must match.
 */

interface Outcome {
  value: unknown;
  threw: string | null;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.constructor.name : `thrown:${typeof error}`;
}

function makeSandbox(): Record<string, unknown> {
  const sandbox = Object.create(globalThis) as Record<string, unknown>;
  sandbox.out = undefined;
  return sandbox;
}

function lower(code: string) {
  const parsed = parseSync('oracle.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error(`fixture does not parse: ${parsed.errors[0]?.message}`);
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

async function outcome(run: () => unknown, sandbox: Record<string, unknown>): Promise<Outcome> {
  try {
    await run();
    return { value: sandbox.out, threw: null };
  } catch (error) {
    return { value: undefined, threw: errorName(error) };
  }
}

function vmOutcome(code: string): Promise<Outcome> {
  const sandbox = makeSandbox();
  return outcome(() => {
    const module = lower(code);
    return runVm(compileModule(module), 0, [], { globals: sandbox });
  }, sandbox);
}

function oracleOutcome(code: string): Promise<Outcome> {
  const sandbox = makeSandbox();
  return outcome(() => {
    const module = lower(code);
    return runOracle(module, 0, [], { globals: sandbox });
  }, sandbox);
}

const CORPUS: readonly { name: string; code: string }[] = [
  { name: 'integer arithmetic', code: 'out = (2 + 3 * 4) | 0;' },
  { name: 'string concatenation', code: 'out = 1 + "2" + true;' },
  { name: 'bigint arithmetic', code: 'out = 1n + 2n;' },
  { name: 'mixed bigint throws', code: 'out = 1n + 1;' },
  { name: 'comparisons', code: 'out = [1 < 2, "1" == 1, 1n === 1].join(",");' },
  { name: 'typeof globals', code: 'out = typeof missingValue + typeof out;' },
  {
    name: 'array callbacks',
    code: 'out = [1, 2, 3].map((x) => x * 2).join("-");',
  },
  {
    name: 'closure counter',
    code: 'function counter() { let n = 0; return () => ++n; } const c = counter(); out = c() + c();',
  },
  {
    name: 'object and array literals',
    code: 'const o = { a: 1, b: 2 }; const a = [o.a, o.b]; out = a[0] + a[1] + o.b;',
  },
  {
    name: 'object rest and array rest',
    code: 'const { a, ...rest } = { a: 1, b: 2 }; const [first, ...tail] = [3, 4, 5]; out = a + rest.b + first + tail.length;',
  },
  {
    name: 'for and while loops',
    code: 'let total = 0; for (let i = 0; i < 4; i++) total += i; let j = 0; while (j < 3) { total += j; j++; } out = total;',
  },
  {
    name: 'try catch finally',
    code: 'let x = 1; try { x = 2; throw new RangeError("boom"); } catch (e) { x += e.message.length; } finally { x += 10; } out = x;',
  },
  {
    name: 'unhandled throw',
    code: 'function boom() { throw new TypeError("nope"); } boom();',
  },
  {
    name: 'recursion and call depth',
    code: 'function sum(n) { return n <= 0 ? 0 : n + sum(n - 1); } out = sum(10);',
  },
  {
    name: 'class instance',
    code: 'class Box { constructor(v) { this.v = v; } read() { return this.v; } } out = new Box(7).read();',
  },
  {
    name: 'class inheritance and super',
    code: 'class A { constructor(v) { this.v = v; } read() { return this.v; } } class B extends A { constructor(v) { super(v + 1); } read() { return super.read() + 1; } } out = new B(1).read();',
  },
  {
    name: 'arrow this capture',
    code: 'const holder = { value: 5, get: function () { return (() => this.value)(); } }; out = holder.get();',
  },
  {
    name: 'async await',
    code: 'async function bump(v) { return (await Promise.resolve(v)) + 1; } out = await bump(1);',
  },
  {
    name: 'async rejection caught',
    code: 'async function fail() { throw new RangeError("async"); } try { await fail(); } catch (e) { out = e.message; }',
  },
];

describe('ir/oracle differential (V2-1)', () => {
  for (const fixture of CORPUS) {
    it(`matches the register VM: ${fixture.name}`, async () => {
      const [vm, oracle] = await Promise.all([vmOutcome(fixture.code), oracleOutcome(fixture.code)]);
      expect(oracle).toEqual(vm);
    });
  }

  it('honours the call-depth cap', () => {
    const module = lower('function f(n) { return n <= 0 ? 0 : f(n - 1); } out = f(4);');
    const sandbox = makeSandbox();
    expect(runOracle(module, 0, [], { globals: sandbox, maxCallDepth: 8 })).toBeUndefined();
    expect(sandbox.out).toBe(0);
    expect(() =>
      runOracle(module, 0, [], { globals: makeSandbox(), maxCallDepth: 2 }),
    ).toThrow('Maximum call stack size exceeded');
  });

  it('runs closures invoked by host callbacks after the entry returns', () => {
    const module = lower(
      'const values = [1, 2, 3]; out = values.map((value) => value * 3).reduce((a, b) => a + b, 0);',
    );
    const sandbox = makeSandbox();
    runOracle(module, 0, [], { globals: sandbox });
    expect(sandbox.out).toBe(18);
  });
});
