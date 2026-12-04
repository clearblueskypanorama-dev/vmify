import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { lowerProgram } from '../src/ir/lower.js';
import { runOracle } from '../src/ir/oracle.js';
import type { PipelineRecipe } from '../src/pipeline/presets.js';
import { runRegisterPipeline } from '../src/pipeline/register.js';

/**
 * Differential harness: the same snippet runs natively and through the VM, and
 * the observable outcome must match.
 *
 * Native execution uses `with (sandbox) { … }` inside a non-strict
 * `new Function`, so `out = …` writes land on a plain object and no process
 * globals are touched. This keeps both sides in the same realm, which matters
 * because thrown errors are compared by constructor.
 *
 * Snippets must therefore only assign to keys the harness seeds, and must stay
 * inside the v0 subset (module semantics otherwise). They must not depend on
 * strict-mode `this` coercion: the native side is sloppy, the VM side is strict.
 */

interface Outcome {
  value: unknown;
  threw: string | null;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.constructor.name : `thrown:${typeof error}`;
}

function makeSandbox(): Record<string, unknown> {
  // Inherit the standard globals so NaN, Infinity and friends resolve, while
  // assignments still land on the sandbox instead of the real global object.
  const sandbox = Object.create(globalThis) as Record<string, unknown>;
  sandbox.out = undefined;
  return sandbox;
}

function vmOutcome(code: string): Outcome {
  const sandbox = makeSandbox();
  try {
    const parsed = parseSync('case.mjs', code, { sourceType: 'module', preserveParens: false });
    if (parsed.errors.length > 0) throw new Error('fixture does not parse');
    const { module } = lowerProgram(parsed.program, { sourceType: 'module' });
    runOracle(module, 0, [], { globals: sandbox });
    return { value: sandbox.out, threw: null };
  } catch (error) {
    return { value: undefined, threw: errorName(error) };
  }
}

function nativeOutcome(code: string): Outcome {
  const sandbox = makeSandbox();
  try {
    const runner = new Function('__sandbox', `with (__sandbox) { ${code} }`);
    runner(sandbox);
    return { value: sandbox.out, threw: null };
  } catch (error) {
    return { value: undefined, threw: errorName(error) };
  }
}

const CORPUS: { name: string; code: string }[] = [
  // arithmetic and coercion
  { name: 'integer addition', code: 'out = 2 + 3;' },
  { name: 'operator precedence', code: 'out = 1 + 2 * 3;' },
  { name: 'exponent is right associative', code: 'out = 2 ** 3 ** 2;' },
  { name: 'float precision', code: 'out = 0.1 + 0.2;' },
  { name: 'string concatenation', code: 'out = 1 + "2";' },
  { name: 'string numeric subtraction', code: 'out = "5" - 2;' },
  { name: 'null plus number', code: 'out = null + 1;' },
  { name: 'undefined plus number', code: 'out = undefined + 1;' },
  { name: 'boolean plus boolean', code: 'out = true + true;' },
  { name: 'bigint addition', code: 'out = 1n + 2n;' },
  { name: 'mixed bigint throws', code: 'out = 1n + 1;' },
  { name: 'negative modulo', code: 'out = -5 % 3;' },
  { name: 'division by zero', code: 'out = 1 / 0;' },
  { name: 'negative zero product', code: 'out = -0 * 1;' },

  // equality
  { name: 'null loose equals undefined', code: 'out = null == undefined;' },
  { name: 'empty string loose equals zero', code: 'out = 0 == "";' },
  { name: 'nan is not equal to itself', code: 'out = NaN == NaN;' },
  { name: 'bigint loose equals number', code: 'out = 1n == 1;' },
  { name: 'bigint strict differs from number', code: 'out = 1n === 1;' },
  { name: 'string number loose equality', code: 'out = "1" == 1;' },

  // unary
  { name: 'typeof null', code: 'out = typeof null;' },
  { name: 'typeof undeclared', code: 'out = typeof missingName;' },
  { name: 'typeof bigint', code: 'out = typeof 1n;' },
  { name: 'logical not on empty string', code: 'out = !"";' },
  { name: 'bitwise not', code: 'out = ~5;' },
  { name: 'unary minus on string', code: 'out = -"3";' },
  { name: 'unary plus on boolean', code: 'out = +true;' },
  { name: 'void yields undefined', code: 'out = void 0;' },

  // variables and TDZ
  { name: 'block shadowing', code: 'let x = 1; { let x = 2; out = x; }' },
  { name: 'outer binding preserved', code: 'let x = 1; { let x = 2; } out = x;' },
  { name: 'var hoisting', code: 'function f() { { var v = 5; } return v; } out = f();' },
  { name: 'bare let is undefined', code: 'let y; out = y;' },
  { name: 'read before let throws', code: 'out = z; let z = 1;' },
  { name: 'self reference throws', code: 'let s = s;' },
  { name: 'typeof before let throws', code: 'out = typeof t; let t = 1;' },
  { name: 'read after later write', code: 'let a = 1; out = a + (a = 5);' },

  // assignment and updates
  { name: 'assignment value', code: 'let a; out = (a = 3);' },
  { name: 'compound assignment', code: 'let a = 1; a += 2; out = a;' },
  { name: 'postfix string increment', code: 'let s = "5"; s++; out = s;' },
  { name: 'postfix returns converted value', code: 'let s = "5"; out = s++;' },
  { name: 'bigint decrement', code: 'let b = 2n; b--; out = b;' },
  { name: 'prefix increment', code: 'let n = 1; out = ++n;' },

  // logical and conditional
  { name: 'or returns operand', code: 'out = 0 || "a";' },
  { name: 'and returns operand', code: 'out = 1 && 2;' },
  { name: 'nullish keeps zero', code: 'out = 0 ?? 5;' },
  { name: 'nullish replaces null', code: 'out = null ?? 5;' },
  { name: 'conditional true branch', code: 'out = 1 < 2 ? "y" : "n";' },
  { name: 'conditional false branch', code: 'out = 2 < 1 ? "y" : "n";' },

  // control flow
  {
    name: 'while accumulate',
    code: 'let i = 0; let s = 0; while (i < 10) { s += i; i++; } out = s;',
  },
  { name: 'while break', code: 'let i = 0; while (true) { i++; if (i === 4) break; } out = i;' },
  {
    name: 'while continue',
    code: 'let i = 0; let s = 0; while (i < 6) { i++; if (i % 2) continue; s += i; } out = s;',
  },
  {
    name: 'for continue reaches update',
    code: 'let s = 0; for (let i = 0; i < 6; i++) { if (i % 2) continue; s += i; } out = s;',
  },
  {
    name: 'do-while continue reaches test',
    code: 'let i = 0; let s = 0; do { i++; if (i === 3) continue; s += i; } while (i < 5); out = s;',
  },
  { name: 'nested loops', code: 'let s = 0; for (let i = 0; i < 3; i++) { for (let j = 0; j < 3; j++) { s += i * j; } } out = s;' },
  { name: 'if else chain', code: 'let n = 5; if (n < 3) out = "s"; else if (n < 7) out = "m"; else out = "l";' },

  // switch and labels
  {
    name: 'switch matches a case and breaks',
    code: 'let s = ""; switch (2) { case 1: s += "a"; break; case 2: s += "b"; break; default: s += "c"; } out = s;',
  },
  {
    name: 'switch falls through case bodies',
    code: 'let s = ""; switch (1) { case 1: s += "a"; case 2: s += "b"; break; case 3: s += "c"; } out = s;',
  },
  {
    name: 'switch default sits in the middle',
    code: 'let s = ""; switch (2) { case 1: s += "a"; break; default: s += "d"; case 3: s += "c"; break; case 4: s += "e"; } out = s;',
  },
  {
    name: 'switch without a match and without default',
    code: 'let s = "x"; switch (2) { case 1: s = "a"; } out = s;',
  },
  {
    name: 'switch compares with strict equality',
    code: 'let s = ""; switch ("1") { case 1: s = "number"; break; default: s = "default"; } out = s;',
  },
  {
    name: 'switch never matches NaN',
    code: 'let s = ""; switch (NaN) { case NaN: s = "nan"; break; default: s = "default"; } out = s;',
  },
  {
    name: 'switch evaluates the discriminant once',
    code: 'let n = 0; switch (++n) { case 1: break; } out = n;',
  },
  {
    name: 'switch stops evaluating case tests at the match',
    code: 'let log = ""; function t(v) { log += v; return v; } switch (2) { case t(1): break; case t(2): break; case t(3): break; } out = log;',
  },
  {
    name: 'switch evaluates tests after the default',
    code: 'let log = ""; switch (9) { case 1: break; default: log += "d"; case 2: log += "b"; break; } out = log;',
  },
  {
    name: 'switch matches a case after the default',
    code: 'let s = ""; switch (2) { default: s += "d"; case 1: s += "a"; break; case 2: s += "b"; break; } out = s;',
  },
  {
    name: 'switch cases share a block scope',
    code: 'switch (1) { case 1: let x = 4; out = x; break; }',
  },
  {
    name: 'switch case test sees a later binding in TDZ',
    code: 'switch (1) { case x: break; case 1: let x = 1; } out = 1;',
  },
  {
    name: 'break leaves only the switch',
    code: 'let s = ""; for (let i = 0; i < 3; i++) { switch (i) { case 1: break; default: s += i; } s += "|"; } out = s;',
  },
  {
    name: 'continue inside a switch continues the loop',
    code: 'let s = ""; for (let i = 0; i < 4; i++) { switch (i) { case 1: continue; default: s += i; } s += "|"; } out = s;',
  },
  {
    name: 'nested switch falls through inside the outer case',
    code: 'let s = ""; switch (1) { case 1: switch (2) { case 2: s += "b"; } s += "a"; break; } out = s;',
  },
  {
    name: 'labeled break leaves both loops',
    code: 'let s = ""; outer: for (let i = 0; i < 3; i++) { for (let j = 0; j < 3; j++) { if (j === 1) break outer; s += i + "" + j; } } out = s;',
  },
  {
    name: 'labeled continue advances the outer loop',
    code: 'let s = ""; outer: for (let i = 0; i < 3; i++) { for (let j = 0; j < 2; j++) { if (j === 1) continue outer; s += i + "" + j; } } out = s;',
  },
  {
    name: 'labeled block break skips the rest',
    code: 'let s = ""; a: { s += "x"; break a; s += "y"; } s += "z"; out = s;',
  },
  {
    name: 'chained labels target one loop',
    code: 'let s = ""; a: b: for (let i = 0; i < 3; i++) { if (i === 1) continue b; if (i === 2) break a; s += i; } out = s;',
  },
  {
    name: 'labeled switch break',
    code: 'let s = ""; sw: switch (1) { case 1: s += "a"; break sw; default: s += "d"; } out = s;',
  },
  {
    name: 'labeled break leaves a switch inside a loop',
    code: 'let s = ""; outer: for (let i = 0; i < 3; i++) { switch (i) { case 1: break outer; default: s += i; } } out = s;',
  },
  {
    name: 'switch break runs the enclosing finally afterward',
    code: 'let s = ""; try { switch (1) { case 1: s += "a"; break; } s += "b"; } finally { s += "f"; } out = s;',
  },
  {
    name: 'break does not run a finally outside the loop',
    code: 'let s = ""; try { while (true) { break; } s += "a"; } finally { s += "f"; } out = s;',
  },
  {
    name: 'continue runs the finally inside the loop',
    code: 'let s = ""; for (let i = 0; i < 3; i++) { try { if (i === 1) continue; s += i; } finally { s += "f"; } } out = s;',
  },
  {
    name: 'break runs the finally inside the loop',
    code: 'let s = ""; for (let i = 0; i < 3; i++) { try { if (i === 1) break; s += i; } finally { s += "f"; } } out = s;',
  },
  {
    name: 'switch hoists a function declared in a later case',
    code: 'switch (1) { case 1: out = f(); break; case 2: function f() { return 7; } }',
  },
  { name: 'empty switch body', code: 'let s = "a"; switch (1) {} out = s;' },
  {
    name: 'empty cases fall through together',
    code: 'let s = ""; switch (3) { case 1: case 2: s += "low"; break; case 3: case 4: s += "high"; } out = s;',
  },
  {
    name: 'labeled do-while continue reaches the test',
    code: 'let s = ""; a: do { s += "x"; if (s.length < 2) continue a; break a; } while (true); out = s;',
  },
  {
    name: 'labeled for-of continue',
    code: 'let s = ""; a: for (const v of [1, 2, 3]) { if (v === 2) continue a; s += v; } out = s;',
  },
  {
    name: 'throw from a switch case reaches catch',
    code: 'let s = ""; try { switch (1) { case 1: throw new Error("x"); } } catch (e) { s = e.message; } out = s;',
  },
  {
    name: 'return from a switch case',
    code: 'function f(x) { switch (x) { case 1: return "a"; default: return "b"; } } out = f(1) + f(2);',
  },
  {
    name: 'switch with only a default case',
    code: 'let s = ""; switch (2) { default: s = "d"; } out = s;',
  },
  {
    name: 'switch case test calls a hoisted function declaration',
    code: 'switch (1) { case f(): out = "hit"; break; default: out = "miss"; function f() { return 1; } }',
  },
  {
    name: 'labeled if break skips the rest',
    code: 'let s = ""; a: if (true) { s += "x"; break a; } s += "y"; out = s;',
  },

  // calls
  { name: 'direct call', code: 'function add(a, b) { return a + b; } out = add(2, 3);' },
  { name: 'extra arguments ignored', code: 'function f(a) { let b = 9; return a + b; } out = f(1, 2, 3);' },
  { name: 'missing arguments are undefined', code: 'function f(a, b) { return b; } out = f(1);' },
  { name: 'recursion factorial', code: 'function fact(n) { return n <= 1 ? 1 : n * fact(n - 1); } out = fact(6);' },
  {
    name: 'recursion fibonacci',
    code: 'function fib(n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); } out = fib(10);',
  },
  {
    name: 'mutual recursion',
    code: 'function even(n) { return n === 0 ? true : odd(n - 1); } function odd(n) { return n === 0 ? false : even(n - 1); } out = even(10);',
  },
  { name: 'call with expressions', code: 'function f(a, b) { return a + b; } let x = 2; out = f(x * 2, x + 1);' },
  {
    name: 'early return',
    code: 'function f(n) { if (n < 0) return "neg"; return "pos"; } out = f(1);',
  },

  // objects, arrays and properties
  { name: 'array literal length', code: 'out = [1, 2, 3].length;' },
  { name: 'array index read', code: 'out = [10, 20][1];' },
  { name: 'array index write', code: 'let a = [1, 2, 3]; a[1] = 5; out = a[1];' },
  { name: 'array compound assignment', code: 'let a = [1]; a[0] += 2; out = a[0];' },
  { name: 'object property read', code: 'let o = { a: 1 }; out = o.a;' },
  { name: 'object property write', code: 'let o = { a: 1 }; o.a = 2; out = o.a;' },
  { name: 'computed member write', code: 'let o = {}; o["k"] = 3; out = o.k;' },
  { name: 'numeric key round trip', code: 'let o = {}; o[1] = "x"; out = o[1];' },
  { name: 'nested property read', code: 'let o = { a: { b: 2 } }; out = o.a.b;' },
  { name: 'shorthand property', code: 'let a = 4; let o = { a }; out = o.a;' },
  { name: 'in operator', code: 'out = "x" in { x: 1 };' },
  { name: 'delete removes property', code: 'let o = { a: 1 }; delete o.a; out = "a" in o;' },
  { name: 'deleted property reads undefined', code: 'let o = { a: 1 }; delete o.a; out = o.a;' },
  { name: 'string length', code: 'out = "abc".length;' },
  { name: 'member postfix increment', code: 'let o = { a: 1 }; o.a++; out = o.a;' },
  { name: 'member postfix result', code: 'let o = { a: 1 }; out = o.a++;' },
  { name: 'member prefix increment', code: 'let o = { a: 1 }; out = ++o.a;' },
  { name: 'computed key from variable', code: 'let o = { x: 1 }; let k = "x"; out = o[k];' },
  { name: 'typeof object literal', code: 'out = typeof { a: 1 };' },
  { name: 'null property read throws', code: 'out = null.x;' },
  { name: 'undefined property read throws', code: 'let o; out = o.x;' },

  // dynamic calls, method receivers and this
  { name: 'global function call', code: 'out = Math.floor(3.7);' },
  { name: 'global function with several arguments', code: 'out = Math.max(1, 5, 3);' },
  { name: 'builtin method on array', code: 'out = [1, 2, 3].join("-");' },
  { name: 'builtin method on string', code: 'out = "abc".toUpperCase();' },
  { name: 'typeof a function value', code: 'out = typeof Math.floor;' },
  { name: 'function value through a binding', code: 'let g = Math.abs; out = g(-3);' },
  {
    name: 'this inside a called method',
    code: 'function f() { return this.v; } let o = { v: 5, f: f }; out = o.f();',
  },
  { name: 'method on a returned object', code: 'function f() { return { n: 2 }; } out = f().n;' },

  // closures and captured cells
  {
    name: 'closure keeps mutable state',
    code: 'function outer() { let n = 0; function inc() { n++; return n; } return inc; } let a = outer(); a(); a(); out = a();',
  },
  {
    name: 'closure sees the latest value',
    code: 'function outer() { let n = 1; function get() { return n; } n = 5; return get; } out = outer()();',
  },
  {
    name: 'closure over a parameter',
    code: 'function outer(x) { function inner() { return x * 2; } return inner; } out = outer(21)();',
  },
  {
    name: 'closure writes a var binding',
    code: 'function outer() { var v = 1; function bump() { v = v + 1; return v; } return bump; } let b = outer(); b(); out = b();',
  },
  {
    name: 'closure over a module binding',
    code: 'let g; function setup() { let s = 7; function read() { return s; } g = read; } setup(); out = g();',
  },
  {
    name: 'separate closures have separate cells',
    code: 'function make(n) { function get() { return n; } return get; } let a = make(1); let b = make(2); out = a() + b();',
  },
  {
    name: 'for-let captures a fresh binding per iteration',
    code: 'function make() { let fns = []; for (let i = 0; i < 3; i++) { function f() { return i; } fns[fns.length] = f; } return fns; } let a = make(); out = a[0]() + "," + a[1]() + "," + a[2]();',
  },
  {
    name: 'for-let body mutation and continue',
    code: 'function make() { let fns = []; for (let i = 0; i < 4; i++) { function f() { return i; } fns[fns.length] = f; if (i === 1) { i = 2; continue; } } return fns; } let a = make(); out = a.length + ":" + a[0]() + "," + a[1]() + "," + a[2]();',
  },

  // constructors
  {
    name: 'new with a message',
    code: 'try { throw new TypeError("boom"); } catch (e) { out = e.message; }',
  },
  {
    name: 'new Error constructor name',
    code: 'try { throw new RangeError("r"); } catch (e) { out = e.constructor.name; }',
  },
  { name: 'new Array length', code: 'out = new Array(3).length;' },
  { name: 'new Date is an object', code: 'out = typeof new Date(0);' },
  {
    name: 'calling a non-constructor throws',
    code: 'try { new Math.floor(1); } catch (e) { out = e.constructor.name; }',
  },

  // exceptions
  { name: 'catch handles a thrown value', code: 'try { throw 1; } catch (e) { out = e; }' },
  {
    name: 'catch handles a TypeError from an operation',
    code: 'try { null.x; } catch (e) { out = e.constructor.name; }',
  },
  { name: 'try body completes normally', code: 'try { out = 1; } catch (e) { out = 2; }' },
  {
    name: 'exception crosses a call boundary',
    code: 'function boom() { throw "x"; } try { boom(); } catch (e) { out = e; }',
  },
  {
    name: 'nested try picks the inner handler',
    code: 'try { try { throw 1; } catch (e) { out = "inner"; } } catch (e) { out = "outer"; }',
  },
  {
    name: 'unhandled exception propagates out',
    code: 'function boom() { throw "y"; } boom(); out = 1;',
  },
  {
    name: 'catch binding shadows an outer name',
    code: 'let e = "outer"; try { throw "inner"; } catch (e) { out = e; }',
  },
  {
    name: 'catch body runs after a later statement fails',
    code: 'let log = ""; try { log += "a"; null.x; log += "b"; } catch (e) { log += "c"; } out = log;',
  },
  // finally
  {
    name: 'finally runs on normal completion',
    code: 'let log = ""; try { log += "a"; } finally { log += "b"; } out = log;',
  },
  {
    name: 'finally runs before a return',
    code: 'let g = ""; function f() { try { return 1; } finally { g = "f"; } } out = f() + ":" + g;',
  },
  {
    name: 'return in finally overrides',
    code: 'function f() { try { return 1; } finally { return 2; } } out = f();',
  },
  {
    name: 'finally runs while an exception propagates',
    code: 'let log = ""; try { try { throw "x"; } finally { log += "i"; } } catch (e) { log += e; } out = log;',
  },
  {
    name: 'catch plus finally',
    code: 'let log = ""; try { throw "e"; } catch (e) { log += "c"; } finally { log += "f"; } out = log;',
  },
  {
    name: 'break inside try runs finally',
    code: 'let log = ""; for (let i = 0; i < 3; i++) { try { if (i === 1) break; log += i; } finally { log += "f"; } } out = log;',
  },
  {
    name: 'finally does not swallow normal flow',
    code: 'let log = ""; try { log += "a"; } finally { log += "b"; } log += "c"; out = log;',
  },

  // function expressions and arrows
  {
    name: 'anonymous function expression',
    code: 'let f = function () { return 3; }; out = f();',
  },
  {
    name: 'immediately invoked function expression',
    code: 'out = (function (x) { return x + 1; })(2);',
  },
  { name: 'concise arrow body', code: 'let f = (x) => x + 1; out = f(2);' },
  { name: 'block arrow body', code: 'let f = (a, b) => { return a * b; }; out = f(3, 4);' },
  {
    name: 'immediately invoked arrow',
    code: 'out = ((x) => x * 3)(3);',
  },
  {
    name: 'function expression closure keeps state',
    code: 'function make() { let n = 0; return function () { n += 1; return n; }; } let c = make(); c(); out = c();',
  },
  {
    name: 'arrow captures the loop binding',
    code: 'function make() { let a = []; for (let i = 0; i < 3; i++) { a[i] = () => i; } return a; } let a = make(); out = a[0]() + "," + a[1]() + "," + a[2]();',
  },
  {
    name: 'function expression uses its receiver',
    code: 'let o = { x: 2, m: function () { return this.x; } }; out = o.m();',
  },
  {
    name: 'arrow uses the enclosing this',
    code: 'let o = { x: 5, m: function () { return (() => this.x)(); } }; out = o.m();',
  },
  {
    name: 'arrow passed to another VM function',
    code: 'function apply(f, x) { return f(x); } out = apply((x) => x * 2, 21);',
  },
  {
    name: 'function expression as an object property',
    code: 'let o = { m: function (x) { return x * 2; } }; out = o.m(4);',
  },
  {
    name: 'function expression sees an uninitialized binding',
    code: 'let f = function () { return x; }; try { f(); } catch (e) { out = e.constructor.name; } let x = 1;',
  },
  {
    name: 'named function expression recurses by name',
    code: 'const f = function fact(n) { return n <= 1 ? 1 : n * fact(n - 1); }; out = f(5);',
  },
  {
    name: 'named function expression name is scoped to its body',
    code: 'const f = function g() { return typeof g; }; out = f() + ":" + typeof g;',
  },
  {
    name: 'named function expression name shadows an outer binding',
    code: 'let g = 1; const f = function g() { return typeof g; }; out = f() + ":" + g;',
  },
  {
    name: 'named function expression name is shadowed by a let',
    code: 'const f = function g() { let g = 5; return g; }; out = f();',
  },
  {
    name: 'named function expression name is shadowed by var',
    code: 'const f = function g() { var g; return typeof g; }; out = f();',
  },
  {
    name: 'nested arrow sees the named function expression',
    code: 'const f = function g(n) { const h = () => (n <= 0 ? 1 : g(n - 1)); return h(); }; out = f(3);',
  },
  {
    name: 'default parameter sees the named function expression',
    code: 'const f = function g(a = g) { return a === g; }; out = f();',
  },
  {
    name: 'named function expression is callable immediately',
    code: 'out = (function f(n) { return n * 2; })(3);',
  },
  {
    name: 'each named function expression evaluation owns its name cell',
    code: 'function make() { return function g() { return g; }; } const a = make(); const b = make(); out = (a() === a) + ":" + (a === b);',
  },

  // destructuring
  { name: 'object destructuring', code: 'let { a, b } = { a: 1, b: 2 }; out = a + b;' },
  { name: 'object destructuring renames', code: 'let { a: x, b: y } = { a: 3, b: 4 }; out = x * y;' },
  { name: 'nested object destructuring', code: 'let { a: { b } } = { a: { b: 5 } }; out = b;' },
  {
    name: 'array destructuring',
    code: 'let [a, b, c] = [1, 2, 3]; out = a + ":" + b + ":" + c;',
  },
  { name: 'array destructuring skips holes', code: 'let [a, , c] = [1, 2, 3]; out = a + c;' },
  { name: 'array destructuring reads a string', code: 'let [a, b] = "hi"; out = a + b;' },
  {
    name: 'object default applies only when undefined',
    code: 'let { a = 5, b = a + 1 } = { a: 2 }; out = a + "," + b;',
  },
  { name: 'nested default', code: 'let { a: { b } = { b: 9 } } = {}; out = b;' },
  {
    name: 'default source is evaluated lazily',
    code: 'let log = ""; function note() { log += "n"; return 1; } let { a = note() } = { a: 0 }; out = a + ":" + log;',
  },
  {
    name: 'computed destructuring key',
    code: 'let log = ""; let k = "a"; let { [k]: v } = { a: 4 }; out = v;',
  },
  {
    name: 'destructuring evaluates the source once',
    code: 'let n = 0; function src() { n += 1; return { a: 1, b: 2 }; } let { a, b } = src(); out = n + ":" + (a + b);',
  },
  { name: 'var destructuring', code: 'var { a } = { a: 7 }; out = a;' },
  { name: 'const destructuring', code: 'const { a } = { a: 8 }; out = a;' },
  {
    name: 'destructured binding captured by a closure',
    code: 'let { a } = { a: 1 }; let f = () => a; a = 2; out = f();',
  },
  {
    name: 'destructured binding is in TDZ for its own default',
    code: 'try { let { a = a } = {}; } catch (e) { out = e.constructor.name; }',
  },
  {
    name: 'pattern parameter',
    code: 'function f({ x, y }) { return x * y; } out = f({ x: 2, y: 3 });',
  },
  {
    name: 'array pattern parameter',
    code: 'function f([a, b]) { return a - b; } out = f([5, 2]);',
  },
  {
    name: 'default parameter',
    code: 'function f(a, b = a + 1) { return b; } out = f(2); out2 = f(2, 9);',
  },
  {
    name: 'default parameter with a pattern',
    code: 'function f({ x = 1 } = {}) { return x; } out = f(); out2 = f({ x: 4 });',
  },
  {
    name: 'later parameter is in TDZ inside a default',
    code: 'function f(a = b, b = 2) { return a; } try { f(); } catch (e) { out = e.constructor.name; }',
  },
  {
    name: 'pattern parameter sees an earlier parameter',
    code: 'function f(a, { b = a * 2 } = {}) { return b; } out = f(3);',
  },
  {
    name: 'destructured parameter captured by a closure',
    code: 'function f({ a }) { return () => a; } out = f({ a: 6 })();',
  },
  {
    name: 'catch parameter pattern',
    code: 'try { throw { message: "boom" }; } catch ({ message }) { out = message; }',
  },
  {
    name: 'catch array pattern',
    code: 'try { throw [4, 5]; } catch ([a, b]) { out = a + b; }',
  },

  // for-of
  { name: 'for-of sums an array', code: 'let s = 0; for (const v of [1, 2, 3]) s += v; out = s;' },
  {
    name: 'for-of iterates a string',
    code: 'let s = ""; for (const ch of "ab") s += ch + ","; out = s;',
  },
  {
    name: 'for-of break stops the loop',
    code: 'let s = 0; for (const v of [1, 2, 3]) { if (v === 2) break; s += v; } out = s;',
  },
  {
    name: 'for-of continue skips an element',
    code: 'let s = 0; for (const v of [1, 2, 3]) { if (v === 2) continue; s += v; } out = s;',
  },
  {
    name: 'for-of over an empty array',
    code: 'let s = 0; for (const v of []) s += v; out = s;',
  },
  {
    name: 'for-of let binding keeps the last value',
    code: 'let last = 0; for (let v of [1, 2, 3]) last = v; out = last;',
  },
  {
    name: 'for-of destructures each element',
    code: 'let s = 0; for (const [a, b] of [[1, 2], [3, 4]]) s += a * b; out = s;',
  },
  {
    name: 'for-of object pattern with a default',
    code: 'let s = ""; for (const { k, v = 1 } of [{ k: "a" }, { k: "b", v: 2 }]) s += k + v; out = s;',
  },
  {
    name: 'for-of gives each iteration its own binding',
    code: 'let fns = []; for (const v of [1, 2, 3]) { fns[fns.length] = () => v; } out = fns[0]() + "," + fns[1]() + "," + fns[2]();',
  },
  {
    name: 'nested for-of loops',
    code: 'let s = 0; for (const a of [1, 2]) { for (const b of [10, 20]) s += a * b; } out = s;',
  },
  {
    name: 'for-of assigns to an existing binding',
    code: 'let x = 0; for (x of [5]) { } out = x;',
  },
  {
    name: 'for-of iterates a native Map',
    code: 'let s = 0; for (const [k, v] of new Map([[1, 2], [3, 4]])) s += k + v; out = s;',
  },
  {
    name: 'for-of head binding is in TDZ for the iterable',
    code: 'try { for (const x of [x]) { } } catch (e) { out = e.constructor.name; }',
  },
  {
    name: 'undefined read after a branch that first used it',
    code: 'let i = 0; while (i < 1) { let x = undefined; i++; } out = undefined;',
  },

  // template literals
  { name: 'template without substitutions', code: 'out = `abc`;' },
  { name: 'template with one substitution', code: 'let x = 2; out = `a${x}b`;' },
  { name: 'template with several substitutions', code: 'out = `${1}-${2}-${3}`;' },
  { name: 'nested template', code: 'out = `a${`b${1}c`}d`;' },
  { name: 'template keeps escaped newlines', code: 'out = `line1\\nline2`;' },
  { name: 'template coerces primitives', code: 'out = `${null},${undefined},${true},${1.5}`;' },
  { name: 'template stringifies an array', code: 'out = `${[1, 2]}`;' },
  {
    name: 'template evaluates substitutions in order',
    code: 'let log = ""; function f(v) { log += v; return v; } out = `${f(1)}${f(2)}` + ":" + log;',
  },
  {
    name: 'template inside a loop',
    code: 'let s = ""; for (const v of [1, 2]) s += `<${v}>`; out = s;',
  },
  {
    name: 'template with a conditional substitution',
    code: 'let v = 3; out = `n=${v > 2 ? "big" : "small"}`;',
  },

  // assignment destructuring
  {
    name: 'array assignment destructuring',
    code: 'let a = 0; let b = 0; [a, b] = [1, 2]; out = a + "," + b;',
  },
  {
    name: 'destructuring assignment swaps two values',
    code: 'let a = 1; let b = 2; [a, b] = [b, a]; out = a + "," + b;',
  },
  {
    name: 'object assignment destructuring',
    code: 'let a = 0; let b = 0; ({ a, b } = { a: 3, b: 4 }); out = a + b;',
  },
  {
    name: 'assignment destructuring into a member',
    code: 'let o = {}; ({ a: o.x } = { a: 5 }); out = o.x;',
  },
  {
    name: 'array destructuring into members',
    code: 'let o = {}; [o.x, o.y] = [1, 2]; out = o.x + o.y;',
  },
  {
    name: 'nested assignment destructuring',
    code: 'let a = 0; let b = 0; [{ a }, [b]] = [{ a: 1 }, [2]]; out = a + b;',
  },
  {
    name: 'assignment destructuring defaults',
    code: 'let a = 0; let b = 0; ({ a = 7, b = 8 } = {}); out = a + b;',
  },
  {
    name: 'assignment default stays lazy',
    code: 'let log = ""; function note() { log += "n"; return 1; } let a = 0; ({ a = note() } = { a: 5 }); out = a + ":" + log;',
  },
  {
    name: 'assignment destructuring evaluates the source once',
    code: 'let n = 0; function src() { n += 1; return [1, 2]; } let a = 0; let b = 0; [a, b] = src(); out = n + ":" + (a + b);',
  },
  {
    name: 'chained destructuring assignments',
    code: 'let a = 0; let b = 0; [a] = [b] = [9]; out = a + b;',
  },
  {
    name: 'for-of destructures into existing bindings',
    code: 'let a = 0; let b = 0; let s = 0; for ([a, b] of [[1, 2], [3, 4]]) s += a + b; out = s;',
  },
  {
    name: 'for-of assigns to a member',
    code: 'let o = { v: 0 }; for (o.v of [5]) { } out = o.v;',
  },
  {
    name: 'for-of object pattern into a binding',
    code: 'let a = 0; for ({ x: a } of [{ x: 2 }]) { } out = a;',
  },

  // classes
  {
    name: 'class constructor and prototype method',
    code: 'class C { constructor(v) { this.v = v; } double() { return this.v * 2; } } out = new C(4).double();',
  },
  {
    name: 'class method chaining through this',
    code: 'class C { constructor() { this.n = 1; } inc() { this.n += 1; return this; } } let c = new C(); c.inc().inc(); out = c.n;',
  },
  {
    name: 'class without a constructor',
    code: 'class Empty {} out = typeof new Empty();',
  },
  {
    name: 'class static method',
    code: 'class C { constructor(v) { this.v = v; } static make(v) { return new C(v); } } out = C.make(5).v;',
  },
  {
    name: 'class static method sees the class as this',
    code: 'class C { static self() { return this === C; } } out = C.self();',
  },
  {
    name: 'class expression',
    code: 'const C = class { m() { return 7; } }; out = new C().m();',
  },
  {
    name: 'named class expression inner name',
    code: 'const C = class Inner { m() { return Inner.name; } }; out = new C().m();',
  },
  {
    name: 'class declaration name and typeof',
    code: 'class C {} out = C.name + ":" + typeof C;',
  },
  {
    name: 'class prototype constructor points back at the class',
    code: 'class C {} out = C.prototype.constructor === C;',
  },
  {
    name: 'class computed method name',
    code: 'let key = "m"; class C { [key]() { return 1; } } out = new C().m();',
  },
  {
    name: 'class computed key sees the class name in TDZ',
    code: 'class C { [C.name]() { return 2; } } out = new C().C();',
  },
  {
    name: 'class instances keep independent state',
    code: 'class C { constructor() { this.v = 0; } } let a = new C(); let b = new C(); a.v = 5; out = a.v + b.v;',
  },
  {
    name: 'class methods are shared between instances',
    code: 'class C { m() {} } let a = new C(); let b = new C(); out = a.m === b.m;',
  },
  {
    name: 'class constructor returning an object replaces the instance',
    code: 'class C { constructor() { return { x: 1 }; } } out = new C().x;',
  },
  {
    name: 'class constructor returning a primitive is ignored',
    code: 'class C { constructor() { this.x = 2; return 9; } } out = new C().x;',
  },
  {
    name: 'class method captures an outer variable',
    code: 'let base = 10; class C { m() { return base; } } out = new C().m();',
  },
  {
    name: 'class declared inside a function',
    code: 'function f() { class C { m() { return 3; } } return new C().m(); } out = f();',
  },
  {
    name: 'class constructor with missing arguments',
    code: 'class C { constructor(a, b) { this.s = a + b; } } out = new C(1).s;',
  },
  {
    name: 'new without parentheses on a class',
    code: 'class C { constructor() { this.v = 8; } } out = new C().v;',
  },
  {
    name: 'class method reads the class name',
    code: 'class C { m() { return C; } } out = new C().m() === C;',
  },
  {
    name: 'static method calls another static method through this',
    code: 'class C { static a() { return 1; } static b() { return this.a() + 1; } } out = C.b();',
  },
  {
    name: 'typeof a virtualized function',
    code: 'function f() {} out = typeof f;',
  },
  {
    name: 'typeof a virtualized method',
    code: 'class C { m() {} } out = typeof new C().m;',
  },

  // class inheritance
  {
    name: 'class extends another class',
    code: 'class A { constructor(v) { this.v = v; } get() { return this.v; } } class B extends A { constructor(v) { super(v + 1); } } out = new B(1).get();',
  },
  {
    name: 'derived class overrides and calls super',
    code: 'class A { m() { return 1; } } class B extends A { m() { return super.m() + 1; } } out = new B().m();',
  },
  {
    name: 'static super method',
    code: 'class A { static s() { return 1; } } class B extends A { static s() { return super.s() + 1; } } out = B.s();',
  },
  {
    name: 'static members are inherited',
    code: 'class A { static s() { return 4; } } class B extends A {} out = B.s();',
  },
  {
    name: 'derived class without a constructor forwards arguments',
    code: 'class A { constructor(v) { this.v = v; } } class B extends A {} out = new B(7).v;',
  },
  {
    name: 'three level super chain',
    code: 'class A { constructor(v) { this.v = v; } m() { return this.v; } } class B extends A { m() { return super.m() + 1; } } class C extends B { m() { return super.m() * 2; } } out = new C(3).m();',
  },
  {
    name: 'super lookup reaches Object.prototype',
    code: 'class A {} class B extends A { m() { return super.toString(); } } out = new B().m();',
  },
  {
    name: 'computed super key',
    code: 'class A { m() { return 3; } } class B extends A { n() { const k = "m"; return super[k](); } } out = new B().n();',
  },
  {
    name: 'arrow inside a method keeps super',
    code: 'class A { m() { return 5; } } class B extends A { m() { const f = () => super.m() + 1; return f(); } } out = new B().m();',
  },
  {
    name: 'super method value can be called detached',
    code: 'class A { m() { return 1; } } class B extends A { n() { const f = super.m; return f() + 1; } } out = new B().n();',
  },
  {
    name: 'parent constructor return object replaces this',
    code: 'class A { constructor() { return { z: 9 }; } } class B extends A { constructor() { super(); } } out = new B().z;',
  },
  {
    name: 'inherited state stays per instance',
    code: 'class A { constructor() { this.n = 0; } } class B extends A { inc() { this.n++; return this; } } const a = new B(); const b = new B(); a.inc(); out = a.n + b.n;',
  },
  {
    name: 'super called twice throws',
    code: 'class A {} class B extends A { constructor() { super(); super(); } } out = new B();',
  },
  {
    name: 'extending a non-constructor throws',
    code: 'class C extends 1 {} out = 1;',
  },
  {
    name: 'inheritance without any constructor still makes instances',
    code: 'class A {} class B extends A {} out = typeof new B();',
  },
  {
    name: 'extends a class that is still in TDZ',
    code: 'class C extends B {} class B {} out = 1;',
  },

  // rest parameters and patterns
  {
    name: 'rest parameter collects extra arguments',
    code: 'function f(...xs) { return xs.length + ":" + xs[0] + xs[2]; } out = f(1, 2, 3);',
  },
  {
    name: 'rest parameter after a normal parameter',
    code: 'function f(a, ...xs) { return a + ":" + xs.length + ":" + xs[0]; } out = f(1, 2, 3);',
  },
  {
    name: 'rest parameter is empty without extra arguments',
    code: 'function f(a, ...xs) { return a + ":" + xs.length; } out = f(1);',
  },
  {
    name: 'rest parameter after a default',
    code: 'function f(a = 9, ...xs) { return a + ":" + xs.length; } out = f(undefined, 2, 3);',
  },
  {
    name: 'rest parameter destructures into a pattern',
    code: 'function f(...[a, b]) { return a + b; } out = f(1, 2, 3);',
  },
  {
    name: 'arrow function rest parameter',
    code: 'const f = (...xs) => xs.length; out = f(1, 2, 3);',
  },
  {
    name: 'rest parameter in a constructor',
    code: 'class C { constructor(...xs) { this.n = xs.length; } } out = new C(1, 2).n;',
  },
  {
    name: 'array pattern rest',
    code: 'const [a, ...rest] = [1, 2, 3]; out = a + ":" + rest.length + ":" + rest[0];',
  },
  {
    name: 'array pattern rest after a hole',
    code: 'const [, ...rest] = [1, 2, 3]; out = rest.length + ":" + rest[0];',
  },
  {
    name: 'array pattern rest on a string',
    code: 'const [a, ...rest] = "abc"; out = a + ":" + rest.length + ":" + rest[1];',
  },
  {
    name: 'object pattern rest',
    code: 'const { a, ...rest } = { a: 1, b: 2, c: 3 }; out = a + ":" + rest.b + rest.c + ":" + ("a" in rest);',
  },
  {
    name: 'object rest excludes a computed key once',
    code: 'const k = "b"; const { a, [k]: x, ...rest } = { a: 1, b: 2, c: 3 }; out = x + ":" + (rest.b === undefined) + ":" + rest.c;',
  },
  {
    name: 'object rest copies symbol keys',
    code: 'const s = Symbol("s"); const { ...rest } = { [s]: 1, a: 2 }; out = rest[s] + ":" + rest.a;',
  },
  {
    name: 'object rest ignores inherited properties',
    code: 'const proto = { a: 1 }; const src = Object.create(proto); src.b = 2; const { ...rest } = src; out = rest.b + ":" + ("a" in rest);',
  },
  {
    name: 'object rest copies primitive own keys',
    code: 'const { ...rest } = "ab"; out = rest[0] + rest[1];',
  },
  {
    name: 'object rest of null throws',
    code: 'const { ...rest } = null; out = 1;',
  },
  {
    name: 'assignment array rest',
    code: 'let a = 0; let rest = null; [a, ...rest] = [1, 2, 3]; out = a + ":" + rest.length;',
  },
  {
    name: 'assignment object rest',
    code: 'let a = 0; let rest = null; ({ a, ...rest } = { a: 1, b: 2 }); out = a + ":" + rest.b;',
  },
  {
    name: 'for-of head array rest',
    code: 'let s = 0; for (const [a, ...r] of [[1, 2, 3]]) s = a + r.length; out = s;',
  },
  {
    name: 'catch parameter object rest',
    code: 'try { throw { a: 1, b: 2 }; } catch ({ a, ...r }) { out = a + r.b; }',
  },
  {
    name: 'nested object rest',
    code: 'const { a, nested: { b, ...nr }, ...rest } = { a: 1, nested: { b: 2, c: 3 }, d: 4 }; out = a + b + nr.c + rest.d;',
  },

  // arguments
  {
    name: 'arguments exposes length and indices',
    code: 'function f() { "use strict"; return arguments.length + ":" + arguments[0] + ":" + arguments[2]; } out = f("a", "b", "c");',
  },
  {
    name: 'arguments keeps extra arguments beyond the parameters',
    code: 'function f(a) { "use strict"; return a + ":" + arguments.length + ":" + arguments[2]; } out = f(1, 2, 3);',
  },
  {
    name: 'arguments fills missing arguments with undefined',
    code: 'function f(a, b) { "use strict"; return arguments.length + ":" + (arguments[1] === undefined); } out = f(1);',
  },
  {
    name: 'arguments has a stable identity per call',
    code: 'function f() { "use strict"; return arguments === arguments; } out = f(1);',
  },
  {
    name: 'parameters do not alias arguments indices',
    code: 'function f(a) { "use strict"; a = 9; return arguments[0]; } out = f(1);',
  },
  {
    name: 'arguments indices do not alias parameters',
    code: 'function f(a) { "use strict"; arguments[0] = 9; return a; } out = f(1);',
  },
  {
    name: 'assigning beyond length keeps length fixed',
    code: 'function f(a) { "use strict"; arguments[4] = 7; return arguments.length + ":" + arguments[4]; } out = f(1, 2);',
  },
  {
    name: 'arguments length is writable',
    code: 'function f() { "use strict"; arguments.length = 1; return arguments.length; } out = f(1, 2, 3);',
  },
  {
    name: 'arrow captures the enclosing arguments',
    code: 'function f(a, b) { "use strict"; const g = () => arguments.length + ":" + arguments[1]; return g(); } out = f(1, 2);',
  },
  {
    name: 'nested arrows share one arguments object',
    code: 'function f() { "use strict"; const g = () => () => arguments.length; return g()(); } out = f(1, 2, 3);',
  },
  {
    name: 'nested function has its own arguments',
    code: 'function outer() { "use strict"; function inner() { return arguments.length; } return inner(1, 2); } out = outer(9, 9, 9);',
  },
  {
    name: 'method arguments',
    code: 'const o = { m: function () { "use strict"; return arguments.length + ":" + arguments[0]; } }; out = o.m(4, 5);',
  },
  {
    name: 'constructor arguments',
    code: 'class C { constructor() { this.n = arguments.length; this.first = arguments[0]; } } const c = new C(1, 2); out = c.n + ":" + c.first;',
  },
  {
    name: 'rest parameters keep arguments unmapped',
    code: 'function f(a, ...rest) { a = 9; return arguments.length + ":" + arguments[0] + ":" + rest.length; } out = f(1, 2, 3);',
  },
  {
    name: 'default parameter reads arguments length',
    code: 'function f(a = arguments.length) { return a; } out = f(undefined);',
  },
  {
    name: 'default parameter reads an argument index',
    code: 'function f(a = arguments[1]) { return a; } out = f(undefined, 8);',
  },
  {
    name: 'delete removes an arguments index',
    code: 'function f() { "use strict"; delete arguments[0]; return arguments.length + ":" + (0 in arguments) + ":" + arguments[0]; } out = f(1, 2);',
  },
  {
    name: 'for-of iterates arguments',
    code: 'function f() { "use strict"; let s = 0; for (const v of arguments) s += v; return s; } out = f(1, 2, 3);',
  },
  {
    name: 'spread forwards arguments',
    code: 'function sum(a, b, c) { "use strict"; return a + b + c; } function f() { "use strict"; return sum(...arguments); } out = f(1, 2, 3);',
  },
  {
    name: 'object spread copies arguments indices',
    code: 'function f() { "use strict"; const o = { ...arguments }; return o[0] + o[1]; } out = f(1, 2);',
  },
  {
    name: 'Object.keys lists arguments indices',
    code: 'function f() { "use strict"; return Object.keys(arguments).join(","); } out = f(1, 2);',
  },
  {
    name: 'arguments is an ordinary object, not an array',
    code: 'function f() { "use strict"; return Array.isArray(arguments) + ":" + typeof arguments; } out = f(1);',
  },
  {
    name: 'strict arguments callee throws',
    code: 'function f() { "use strict"; return arguments.callee; } out = f(1);',
  },

  // iterator close
  {
    name: 'break calls iterator return once',
    code: 'let log = []; const it = { [Symbol.iterator]: function () { const o = { i: 0 }; o.next = function () { o.i++; return { value: o.i, done: false }; }; o.return = function () { log.push("r"); return {}; }; return o; } }; for (const v of it) { log.push(v); if (v === 2) break; } out = log.join(",");',
  },
  {
    name: 'return calls iterator return',
    code: 'let log = []; function f() { const it = { [Symbol.iterator]: function () { const o = { i: 0 }; o.next = function () { o.i++; return { value: o.i, done: false }; }; o.return = function () { log.push("r"); return {}; }; return o; } }; for (const v of it) { return v; } } f(); out = log.join(",");',
  },
  {
    name: 'continue does not close the loop',
    code: 'let log = []; const it = { [Symbol.iterator]: function () { const o = { i: 0 }; o.next = function () { o.i++; return { value: o.i, done: false }; }; o.return = function () { log.push("r"); return {}; }; return o; } }; for (const v of it) { if (v === 1) continue; log.push(v); break; } out = log.join(",");',
  },
  {
    name: 'a throwing body closes the iterator',
    code: 'let log = []; const it = { [Symbol.iterator]: function () { const o = { i: 0 }; o.next = function () { o.i++; return { value: o.i, done: false }; }; o.return = function () { log.push("r"); return {}; }; return o; } }; try { for (const v of it) { throw new Error("b"); } } catch (e) { log.push("c:" + e.message); } out = log.join(",");',
  },
  {
    name: 'a throwing next does not close',
    code: 'let log = []; const it = { [Symbol.iterator]: function () { return { next: function () { throw new Error("n"); }, return: function () { log.push("r"); return {}; } }; } }; try { for (const v of it) {} } catch (e) { log.push("c"); } out = log.join(",");',
  },
  {
    name: 'a throwing head closes the iterator',
    code: 'let log = []; const it = { [Symbol.iterator]: function () { let i = 0; return { next: function () { i++; return { value: null, done: false }; }, return: function () { log.push("r"); return {}; } }; } }; try { for (const [a] of it) {} } catch (e) { log.push(e.constructor.name); } out = log.join(",");',
  },
  {
    name: 'a primitive return result throws',
    code: 'let log = []; const it = { [Symbol.iterator]: function () { const o = { i: 0 }; o.next = function () { o.i++; return { value: o.i, done: false }; }; o.return = function () { log.push("r"); return 1; }; return o; } }; try { for (const v of it) { break; } } catch (e) { log.push(e.constructor.name); } out = log.join(",");',
  },
  {
    name: 'a throwing return replaces a break',
    code: 'let log = []; const it = { [Symbol.iterator]: function () { const o = { i: 0 }; o.next = function () { o.i++; return { value: o.i, done: false }; }; o.return = function () { log.push("r"); throw new Error("ret"); }; return o; } }; try { for (const v of it) { break; } } catch (e) { log.push("c:" + e.message); } out = log.join(",");',
  },
  {
    name: 'a throwing return does not replace a thrown body',
    code: 'let log = []; const it = { [Symbol.iterator]: function () { const o = { i: 0 }; o.next = function () { o.i++; return { value: o.i, done: false }; }; o.return = function () { log.push("r"); throw new Error("ret"); }; return o; } }; try { for (const v of it) { throw new Error("b"); } } catch (e) { log.push("c:" + e.message); } out = log.join(",");',
  },
  {
    name: 'a missing return is a no-op',
    code: 'let log = []; const it = { [Symbol.iterator]: function () { const o = { i: 0 }; o.next = function () { o.i++; return { value: o.i, done: false }; }; return o; } }; for (const v of it) { break; } out = log.length + ":" + 1;',
  },
  {
    name: 'an inner finally runs before the close',
    code: 'let log = []; const it = { [Symbol.iterator]: function () { const o = { i: 0 }; o.next = function () { o.i++; return { value: o.i, done: false }; }; o.return = function () { log.push("r"); return {}; }; return o; } }; for (const v of it) { try { break; } finally { log.push("f"); } } out = log.join(",");',
  },
  {
    name: 'the close runs before an outer finally',
    code: 'let log = []; function f() { try { const it = { [Symbol.iterator]: function () { const o = { i: 0 }; o.next = function () { o.i++; return { value: o.i, done: false }; }; o.return = function () { log.push("r"); return {}; }; return o; } }; for (const v of it) { return 1; } } finally { log.push("f"); } } out = f() + ":" + log.join(",");',
  },
  {
    name: 'labeled continue closes only the inner loop',
    code: 'let log = []; const it = { [Symbol.iterator]: function () { const o = { i: 0 }; o.next = function () { o.i++; return { value: o.i, done: false }; }; o.return = function () { log.push("r"); return {}; }; return o; } }; outer: for (let i = 0; i < 2; i++) { for (const v of it) { continue outer; } } out = log.join(",");',
  },
  {
    name: 'breaking an outer loop closes both iterators',
    code: 'let log = []; const make = function (name) { return { [Symbol.iterator]: function () { const o = { i: 0 }; o.next = function () { o.i++; return { value: o.i, done: false }; }; o.return = function () { log.push(name); return {}; }; return o; } }; }; const inner = make("i"); const outer = make("o"); outer: for (const a of outer) { for (const b of inner) { break outer; } } out = log.join(",");',
  },
  {
    name: 'a return in finally still closes the loop',
    code: 'let log = []; const it = { [Symbol.iterator]: function () { const o = { i: 0 }; o.next = function () { o.i++; return { value: o.i, done: false }; }; o.return = function () { log.push("r"); return {}; }; return o; } }; function f() { for (const v of it) { try { return 1; } finally { return 2; } } } out = f() + ":" + log.join(",");',
  },
  {
    name: 'a return in an inner finally still runs outer finallys',
    code: 'let log = []; function f() { try { try { return 1; } finally { return 2; } } finally { log.push("o"); } } out = f() + ":" + log.join(",");',
  },
  {
    name: 'continue runs an inner finally but not the close',
    code: 'let log = []; const it = { [Symbol.iterator]: function () { const o = { i: 0 }; o.next = function () { o.i++; return { value: o.i, done: false }; }; o.return = function () { log.push("r"); return {}; }; return o; } }; for (const v of it) { if (v === 1) { try { continue; } finally { log.push("f"); } } break; } out = log.join(",");',
  },

  // spread
  {
    name: 'call spread passes array elements',
    code: 'const f = function (a, b, c) { return a + b + c; }; const xs = [1, 2, 3]; out = f(...xs);',
  },
  {
    name: 'call spread between normal arguments',
    code: 'const f = function (a, b, c, d) { return a + ":" + b + ":" + c + ":" + d; }; out = f(0, ...[1, 2], 9);',
  },
  {
    name: 'call spread of a string',
    code: 'const f = function (a, b, c) { return a + b + c; }; out = f(..."abc");',
  },
  {
    name: 'call spread of a set',
    code: 'const f = function (a, b) { return a + b; }; out = f(...new Set([1, 2]));',
  },
  {
    name: 'call spread uses the iterator protocol',
    code: 'const iterable = { [Symbol.iterator]: function () { let i = 0; return { next: function () { i++; return i <= 2 ? { value: i, done: false } : { value: undefined, done: true }; } }; } }; const f = function (a, b) { return a + b; }; out = f(...iterable);',
  },
  {
    name: 'call spread of a non-iterable throws',
    code: 'const f = function (a) { return a; }; out = f(...1);',
  },
  {
    name: 'call spread of a plain object throws',
    code: 'const f = function (a) { return a; }; out = f(...{ a: 1 });',
  },
  {
    name: 'method spread keeps the receiver',
    code: 'const o = { n: 2, add: function (a, b) { return this.n + a + b; } }; out = o.add(...[3, 4]);',
  },
  {
    name: 'computed method spread keeps the receiver',
    code: 'const o = { n: 5, m: function (x) { return this.n * x; } }; const k = "m"; out = o[k](...[2]);',
  },
  {
    name: 'method computed key and spread arguments evaluate in order',
    code: 'let log = ""; const o = { m: function (x) { return log + x; } }; out = o[log += "k"](...[log += "a"]) + ":" + log;',
  },
  {
    name: 'new spread forwards arguments',
    code: 'class C { constructor(a, b) { this.s = a + b; } } out = new C(...[1, 2]).s;',
  },
  {
    name: 'new spread between normal arguments',
    code: 'class C { constructor(a, b, c) { this.s = a + b + c; } } out = new C(0, ...[1, 2]).s;',
  },
  {
    name: 'new spread on a native constructor',
    code: 'out = new Array(...[1, 2, 3]).length;',
  },
  {
    name: 'super spread forwards constructor arguments',
    code: 'class P { constructor(a, b) { this.s = a + b; } } class C extends P { constructor(...args) { super(...args); this.n = args.length; } } const o = new C(...[1, 2]); out = o.s + ":" + o.n;',
  },
  {
    name: 'super method spread keeps this',
    code: 'class P { add(a, b) { return this.base + a + b; } } class C extends P { constructor() { super(); this.base = 10; } run(...xs) { return super.add(...xs); } } out = new C().run(1, 2);',
  },
  {
    name: 'array spread builds elements in order',
    code: 'const xs = [2, 3]; out = [1, ...xs, 4].join(",");',
  },
  {
    name: 'array spread of a string',
    code: 'out = [..."abc"].join("|");',
  },
  {
    name: 'array spread of a set',
    code: 'out = [...new Set([1, 2, 2, 3])].join(",");',
  },
  {
    name: 'array spread uses the iterator protocol',
    code: 'const iterable = { [Symbol.iterator]: function () { let i = 0; return { next: function () { i++; return i <= 2 ? { value: i, done: false } : { value: undefined, done: true }; } }; } }; out = [...iterable].join(",");',
  },
  {
    name: 'array spread of an array of holes fills undefined',
    code: 'out = [...Array(2)].length + ":" + (0 in [...Array(2)]);',
  },
  {
    name: 'array spread of a non-iterable throws',
    code: 'out = [...1];',
  },
  {
    name: 'array spread nested in another spread',
    code: 'const xs = [1, 2]; out = [...[...xs], 3].join(",");',
  },
  {
    name: 'object spread copies own enumerable properties',
    code: 'const o = { a: 1, ...{ b: 2, c: 3 } }; out = o.a + o.b + o.c;',
  },
  {
    name: 'object spread later properties overwrite',
    code: 'const o = { a: 1, ...{ a: 2, b: 3 } }; out = o.a + ":" + o.b;',
  },
  {
    name: 'object spread copies symbol keys',
    code: 'const s = Symbol("s"); const src = { [s]: 1, a: 2 }; const o = { a: 0, ...src }; out = o.a + ":" + o[s];',
  },
  {
    name: 'object spread creates an own __proto__ property',
    code: 'const src = JSON.parse(\'{"__proto__": {"x": 1}}\'); const o = { ...src }; out = (Object.getPrototypeOf(o) === Object.prototype) + ":" + o.__proto__.x;',
  },
  {
    name: 'object spread reads through getters',
    code: 'const proto = {}; const src = Object.create(proto); Object.defineProperty(src, "a", { get: Object.getPrototypeOf, enumerable: true }); const o = { ...src }; out = (o.a === proto) + ":" + ("a" in o);',
  },
  {
    name: 'object spread skips non-enumerable properties',
    code: 'const src = {}; Object.defineProperty(src, "hidden", { value: 1, enumerable: false }); src.shown = 2; const o = { ...src }; out = ("hidden" in o) + ":" + o.shown;',
  },
  {
    name: 'object spread ignores inherited properties',
    code: 'const proto = { a: 1 }; const src = Object.create(proto); src.b = 2; const o = { ...src }; out = o.b + ":" + ("a" in o);',
  },
  {
    name: 'object spread skips null and undefined',
    code: 'const o = { ...null, ...undefined, a: 1 }; out = o.a;',
  },
  {
    name: 'object spread of a primitive string',
    code: 'const o = { ..."ab" }; out = o[0] + o[1];',
  },
  {
    name: 'object spread keeps source order with later properties',
    code: 'const o = { a: 1, ...{ b: 2 }, c: 3, ...{ d: 4 } }; out = o.a + o.b + o.c + o.d;',
  },

  // regexp literals and primitive delete regressions
  {
    name: 'regexp literal test and flags',
    code: 'out = /foo[0-9]+/i.test("barFOO42");',
  },
  {
    name: 'regexp literal creates a fresh instance per evaluation',
    code: 'function f(s) { const r = /a/g; return r.exec(s).index; } out = f("aa") + ":" + f("aa");',
  },
  {
    name: 'delete property on number primitive returns true',
    code: 'out = delete (1).a;',
  },
  {
    name: 'delete missing property on string primitive returns true',
    code: 'out = delete "abc".foo;',
  },
];

describe('differential: native vs lowered VM', () => {
  for (const fixture of CORPUS) {
    it(fixture.name, () => {
      const expected = nativeOutcome(fixture.code);
      const actual = vmOutcome(fixture.code);
      expect(actual.threw).toBe(expected.threw);
      expect(Object.is(actual.value, expected.value)).toBe(true);
    });
  }
});

const RECIPE: PipelineRecipe = {
  version: 'v2',
  nodeCount: 1,
  fuse: true,
  dynamicSuperops: false,
};

function compileOf(code: string) {
  const parsed = parseSync('case.mjs', code, { sourceType: 'module', preserveParens: false });
  const { module } = lowerProgram(parsed.program, { sourceType: 'module' });
  return runRegisterPipeline(module, RECIPE, { seed: 0, nodeCount: 1 }).compilation.program;
}

describe('differential: compilation determinism', () => {
  it('produces identical bytecode across two compilations', () => {
    for (const fixture of CORPUS) {
      const first = compileOf(fixture.code);
      const second = compileOf(fixture.code);
      expect(second.functions.length).toBe(first.functions.length);
      first.functions.forEach((fn, index) => {
        const other = second.functions[index]!;
        expect(other.code).toEqual(fn.code);
        expect(other.slotCount).toBe(fn.slotCount);
        expect(other.paramCount).toBe(fn.paramCount);
        expect(other.consts.length).toBe(fn.consts.length);
      });
    }
  });
});
