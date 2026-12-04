import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { lowerProgram } from '../src/ir/lower.js';
import { runOracle } from '../src/ir/oracle.js';

/**
 * `V2-1` IR oracle contract. Native-vs-lowered differentials live in
 * `differential.test.ts`; this file covers oracle-specific plumbing.
 */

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

describe('ir/oracle contract (V2-1)', () => {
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

  it('returns a promise for an async entry', async () => {
    const module = lower('out = await Promise.resolve(4);');
    const sandbox = makeSandbox();
    const result = runOracle(module, 0, [], { globals: sandbox });
    expect(result).toBeInstanceOf(Promise);
    await result;
    expect(sandbox.out).toBe(4);
  });

  it('reports the constructor of a thrown error', () => {
    const module = lower('function boom() { throw new TypeError("nope"); } boom();');
    expect(() => runOracle(module, 0, [], { globals: makeSandbox() })).toThrow(TypeError);
  });
});
