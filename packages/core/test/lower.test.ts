import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { UnsupportedSyntaxError, lowerProgram } from '../src/ir/lower.js';
import { compileModule } from '../src/backends/register.js';
import { runtime } from '../src/index.js';

/**
 * The entry function returns `undefined`, so lowered code reports results by
 * writing to properties that already exist on the injected global object.
 * Module mode is strict, so creating new globals would throw by design.
 */
function evaluate(code: string): { globals: Record<string, unknown>; error: unknown } {
  const globals: Record<string, unknown> = { out: undefined, out2: undefined, out3: undefined };
  const parsed = parseSync('case.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) {
    throw new Error(`fixture does not parse: ${parsed.errors[0]?.message ?? 'unknown'}`);
  }
  try {
    const { module } = lowerProgram(parsed.program, { sourceType: 'module' });
    const program = compileModule(module);
    runtime.runVm(program, 0, [], { globals });
    return { globals, error: undefined };
  } catch (error) {
    return { globals, error };
  }
}

function value(code: string): unknown {
  const result = evaluate(code);
  if (result.error !== undefined) throw result.error;
  return result.globals.out;
}

describe('lowering: expressions and variables', () => {
  it('evaluates arithmetic with operator precedence', () => {
    expect(value('out = 1 + 2 * 3;')).toBe(7);
    expect(value('out = 2 ** 3 ** 2;')).toBe(512);
    expect(value('out = (2 ** 3) ** 2;')).toBe(64);
  });

  it('keeps host coercion rules', () => {
    expect(value('out = "a" + 1;')).toBe('a1');
    expect(value('out = 1 + "1";')).toBe('11');
    expect(value('out = 1n + "1";')).toBe('11');
  });

  it('declares and reads let, const and var', () => {
    expect(value('let x = 1; const y = 2; var z = 3; out = x + y + z;')).toBe(6);
    expect(value('{ var v = 5; } out = v;')).toBe(5);
    expect(value('let x = 1; { let x = 2; out = x; }')).toBe(2);
  });

  it('initializes a bare declaration to undefined', () => {
    expect(value('let x; out = x;')).toBeUndefined();
    expect(value('var x; out = x;')).toBeUndefined();
  });

  it('reads before the declaration throws a ReferenceError', () => {
    const error = evaluate('out = x; let x = 1;').error;
    expect(error).toBeInstanceOf(ReferenceError);
  });

  it('throws for a self-referential initializer', () => {
    expect(evaluate('let x = x;').error).toBeInstanceOf(ReferenceError);
  });

  it('runs TDZ checks through typeof but not through the global escape hatch', () => {
    expect(evaluate('out = typeof x; let x = 1;').error).toBeInstanceOf(ReferenceError);
    expect(value('out = typeof missingGlobalName;')).toBe('undefined');
  });

  it('keeps the value read before a later write', () => {
    expect(value('let x = 1; out = x + (x = 5);')).toBe(6);
  });

  it('handles assignment, compound assignment and updates', () => {
    expect(value('let a; out = (a = 3);')).toBe(3);
    expect(value('let a = 1; a += 2; out = a;')).toBe(3);
    expect(
      evaluate('let a = 1; out = a++; out2 = a;').globals,
    ).toEqual({ out: 1, out2: 2, out3: undefined });
    expect(
      evaluate('let a = 1; out = ++a; out2 = a;').globals,
    ).toEqual({ out: 2, out2: 2, out3: undefined });
  });

  it('applies ToNumeric on increment', () => {
    expect(evaluate('let s = "5"; out = s++; out2 = s;').globals).toEqual({
      out: 5,
      out2: 6,
      out3: undefined,
    });
    expect(evaluate('let b = 1n; out = b++; out2 = b;').globals).toEqual({
      out: 1n,
      out2: 2n,
      out3: undefined,
    });
  });

  it('short-circuits logical operators and returns operands', () => {
    expect(value('out = 0 || "a";')).toBe('a');
    expect(value('out = 1 && 2;')).toBe(2);
    expect(value('out = 0 && 2;')).toBe(0);
    expect(value('out = null ?? 3;')).toBe(3);
    expect(value('out = 0 ?? 3;')).toBe(0);
    expect(value('out = undefined || "x";')).toBe('x');
  });

  it('evaluates the conditional operator', () => {
    expect(value('out = 1 < 2 ? "y" : "n";')).toBe('y');
    expect(value('out = 2 < 1 ? "y" : "n";')).toBe('n');
  });

  it('preserves -0 and NaN', () => {
    expect(Object.is(value('let z = -0; out = z;'), -0)).toBe(true);
    expect(Number.isNaN(value('out = 0 / 0;'))).toBe(true);
  });

  it('evaluates unary operators', () => {
    expect(value('out = typeof 1;')).toBe('number');
    expect(value('out = !0;')).toBe(true);
    expect(value('out = ~1;')).toBe(-2);
    expect(value('out = -"3";')).toBe(-3);
    expect(value('out = +"10";')).toBe(10);
    expect(value('out = void 1;')).toBeUndefined();
  });
});

describe('lowering: control flow and calls', () => {
  it('branches with if/else', () => {
    expect(value('let a = 1; if (a) out = "t"; else out = "f";')).toBe('t');
    expect(value('let a = 0; if (a) out = "t"; else out = "f";')).toBe('f');
    expect(value('if (0) out = 1; out2 = 2;')).toBeUndefined();
  });

  it('runs while loops with break and continue', () => {
    expect(value('let i = 0; while (true) { i++; if (i === 3) break; } out = i;')).toBe(3);
    expect(
      value('let i = 0; let s = 0; while (i < 5) { i++; if (i === 2) continue; s += i; } out = s;'),
    ).toBe(13);
  });

  it('sends do-while continue to the test', () => {
    expect(
      value('let i = 0; let s = 0; do { i++; if (i === 2) continue; s += i; } while (i < 4); out = s;'),
    ).toBe(8);
  });

  it('sends for continue to the update expression', () => {
    expect(
      value('let s = 0; for (let i = 0; i < 5; i++) { if (i === 2) continue; s += i; } out = s;'),
    ).toBe(8);
  });

  it('keeps for-loop let bindings scoped to the loop', () => {
    expect(value('for (let i = 0; i < 3; i++) {} out = typeof i;')).toBe('undefined');
  });

  it('calls statically known functions', () => {
    expect(value('function add(a, b) { return a + b; } out = add(2, 3);')).toBe(5);
  });

  it('does not let extra arguments reach callee locals', () => {
    expect(value('function f(a) { let b = 9; return a + b; } out = f(1, 2, 3);')).toBe(10);
  });

  it('supports direct recursion', () => {
    expect(
      value('function fact(n) { return n <= 1 ? 1 : n * fact(n - 1); } out = fact(5);'),
    ).toBe(120);
  });

  it('reports stack exhaustion as a RangeError', () => {
    expect(evaluate('function f(n) { return f(n + 1); } out = f(0);').error).toBeInstanceOf(
      RangeError,
    );
  });

  it('calls a reassigned function binding dynamically and fails at run time', () => {
    expect(evaluate('function f() { return 1; } f = 2; out = f();').error).toBeInstanceOf(TypeError);
  });
});

describe('lowering: unsupported syntax', () => {
  function unsupported(code: string): unknown {
    const parsed = parseSync('case.mjs', code, { sourceType: 'module', preserveParens: false });
    return (() => {
      try {
        lowerProgram(parsed.program, { sourceType: 'module' });
      } catch (error) {
        return error;
      }
      return undefined;
    })();
  }

  it('rejects constructs outside the v0 subset', () => {
    expect(unsupported('switch (1) { default: out = 1; }')).toBeInstanceOf(UnsupportedSyntaxError);
    expect(unsupported('class C extends null {}')).toBeInstanceOf(UnsupportedSyntaxError);
    expect(unsupported('class C { m() { super.x = 1; } }')).toBeInstanceOf(UnsupportedSyntaxError);
    expect(unsupported('out = { m() { return super.x; } };')).toBeInstanceOf(UnsupportedSyntaxError);
    expect(unsupported('class C { x = 1; }')).toBeInstanceOf(UnsupportedSyntaxError);
    expect(unsupported('class C { #m() {} }')).toBeInstanceOf(UnsupportedSyntaxError);
    expect(unsupported('class C { get x() { return 1; } }')).toBeInstanceOf(UnsupportedSyntaxError);
    expect(unsupported('class C { static {} }')).toBeInstanceOf(UnsupportedSyntaxError);
    expect(unsupported('for ([a, ...rest] of [[1]]) {}')).toBeInstanceOf(UnsupportedSyntaxError);
    expect(unsupported('async function f() { for await (const x of []) {} }')).toBeInstanceOf(
      UnsupportedSyntaxError,
    );
    expect(unsupported('const { a, ...rest } = { a: 1 };')).toBeInstanceOf(UnsupportedSyntaxError);
    expect(unsupported('const [first, ...rest] = [1, 2];')).toBeInstanceOf(UnsupportedSyntaxError);
    expect(unsupported('const [, ...rest] = [1, 2];')).toBeInstanceOf(UnsupportedSyntaxError);
    expect(unsupported('function f(...args) { return args; }')).toBeInstanceOf(
      UnsupportedSyntaxError,
    );
    expect(unsupported('[a, ...rest] = [1, 2];')).toBeInstanceOf(UnsupportedSyntaxError);
    expect(unsupported('const c = 1; c = 2;')).toBeInstanceOf(UnsupportedSyntaxError);
    expect(unsupported('const c = 1; [c] = [2];')).toBeInstanceOf(UnsupportedSyntaxError);
    expect(unsupported('const f = function g() { return 1; };')).toBeInstanceOf(
      UnsupportedSyntaxError,
    );
    expect(unsupported('out = { ...other };')).toBeInstanceOf(UnsupportedSyntaxError);
    expect(unsupported('out = tag`x`;')).toBeInstanceOf(UnsupportedSyntaxError);
    expect(unsupported('out = [1, , 3];')).toBeInstanceOf(UnsupportedSyntaxError);
  });

  it('rejects script source type', () => {
    const parsed = parseSync('case.cjs', 'var x = 1;', { sourceType: 'script', preserveParens: false });
    expect(() => lowerProgram(parsed.program, { sourceType: 'script' })).toThrow(
      UnsupportedSyntaxError,
    );
  });
});
