import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileRegisterModule } from '../src/arch/register/compiler.js';
import { emitRegisterRuntime } from '../src/arch/register/emitter.js';
import { validateRegisterProgram } from '../src/arch/register/validator.js';
import { partitionModule } from '../src/graph/partition.js';
import { obfuscate } from '../src/index.js';
import { lowerProgram } from '../src/ir/lower.js';
import { runOracle } from '../src/ir/oracle.js';
import type { ModuleIR } from '../src/ir/types.js';
import type { RuntimeHooks } from '../src/pipeline/types.js';

const SEED = 5;

interface Fixture {
  readonly name: string;
  readonly code: string;
}

const CORPUS: readonly Fixture[] = [
  { name: 'integer arithmetic', code: 'out = (2 + 3 * 4) | 0;' },
  {
    name: 'loop and branch',
    code: 'let total = 0; for (let i = 0; i < 8; i++) { if (i % 2 === 0) total += i; else total -= 1; } out = total;',
  },
  {
    name: 'closure',
    code: 'function counter() { let n = 0; return () => ++n; } const c = counter(); out = c() + c();',
  },
  {
    name: 'object and array',
    code: 'const o = { a: 1, b: 2 }; const a = [o.a, o.b]; out = a[0] + a[1] + o.b;',
  },
  {
    name: 'global write in strict function',
    code: 'function set() { "use strict"; out = 7; } set();',
  },
  {
    name: 'try catch',
    code: 'let x = 1; try { x = 2; throw new RangeError("boom"); } catch (e) { x += e.message.length; } out = x;',
  },
  {
    name: 'class',
    code: 'class Box { constructor(v) { this.v = v; } read() { return this.v; } } out = new Box(7).read();',
  },
  {
    name: 'class inheritance',
    code: 'class A { constructor(v) { this.v = v; } read() { return this.v; } } class B extends A { constructor(v) { super(v + 1); } read() { return super.read() + 1; } } out = new B(1).read();',
  },
  {
    name: 'arguments and rest',
    code: 'function f(a, ...rest) { return a + rest.length + arguments.length; } out = f(1, 2, 3);',
  },
  {
    name: 'async await',
    code: 'async function bump(v) { return (await Promise.resolve(v)) + 1; } bump(1).then((v) => { out = v; });',
  },
  { name: 'typeof globals', code: 'out = typeof missingValue + typeof out;' },
  {
    name: 'object rest',
    code: 'const { a, ...rest } = { a: 1, b: 2 }; out = a + rest.b;',
  },
  {
    name: 'array rest',
    code: 'const [first, ...tail] = [3, 4, 5]; out = first + tail.length;',
  },
  {
    name: 'object spread',
    code: 'const o = { ...{ a: 1 }, b: 2 }; out = o.a + o.b;',
  },
  {
    name: 'array push',
    code: 'const a = [1]; a.push(2); out = a[0] + a[1];',
  },
  {
    name: 'increment and decrement',
    code: 'let x = 1; x++; ++x; x--; out = x;',
  },
  { name: 'in operator', code: "out = 'a' in { a: 1 };" },
  {
    name: 'delete property',
    code: 'const o = { a: 1 }; delete o.a; out = o.a === undefined;',
  },
  { name: 'array spread', code: "out = [...[1, 2], 3].join(',');" },
  {
    name: 'native callbacks',
    code: "out = [1, 2, 3].map((x) => x * 2).join('-');",
  },
  {
    name: 'for-of',
    code: 'let s = 0; for (const x of [1, 2, 3]) s += x; out = s;',
  },
  {
    name: 'string length and index',
    code: "const s = 'abc'; out = s.length + s[1];",
  },
  { name: 'bigint', code: 'out = 1n + 2n;' },
  { name: 'native calls', code: 'out = Math.max(1, 5) + Math.min(2, 3);' },
  {
    name: 'do while',
    code: 'let x = 0; do { x++; } while (x < 3); out = x;',
  },
  {
    name: 'switch',
    code: 'switch (2) { case 1: out = 1; break; case 2: out = 2; break; default: out = 3; }',
  },
  {
    name: 'recursive arrow',
    code: 'const f = (n) => n <= 1 ? 1 : n * f(n - 1); out = f(5);',
  },
  {
    name: 'labeled continue',
    code: 'let t = 0; label: for (let i = 0; i < 3; i++) { for (let j = 0; j < 3; j++) { if (j === 2) continue label; t += i * j; } } out = t;',
  },
  { name: 'native constructor', code: 'out = new Date(0).getTime();' },
];

function lower(code: string): ModuleIR {
  const parsed = parseSync('emit.mjs', code, {
    sourceType: 'module',
    preserveParens: false,
  });
  if (parsed.errors.length > 0) throw new Error(parsed.errors[0]?.message);
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function compile(module: ModuleIR) {
  const graph = partitionModule(module, { seed: SEED, nodeCount: 1 });
  return compileRegisterModule(graph, {
    seed: SEED,
    fuse: true,
    dynamicSuperops: false,
  });
}

function emit(module: ModuleIR): string {
  const compiled = compile(module);
  expect(validateRegisterProgram(compiled.program)).toEqual([]);
  return emitRegisterRuntime(compiled.program, { runtimeFnName: '__run' });
}

function runtimeOf(source: string): (
  id: number,
  args: readonly unknown[],
  thisValue?: unknown,
  env?: Record<string, unknown>,
) => unknown {
  const factory = new Function(`${source}\nreturn __run;`) as () => (
    id: number,
    args: readonly unknown[],
    thisValue?: unknown,
    env?: Record<string, unknown>,
  ) => unknown;
  return factory();
}

function makeSandbox(): Record<string, unknown> {
  const sandbox = Object.create(globalThis) as Record<string, unknown>;
  sandbox.out = undefined;
  return sandbox;
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe('register JsAst emitter (V2-3b-1)', () => {
  for (const fixture of CORPUS) {
    it(`matches the VM and oracle for ${fixture.name}`, async () => {
      const module = lower(fixture.code);
      const source = emit(module);
      const run = runtimeOf(source);

      const oracleBox = makeSandbox();
      const oracleValue = await runOracle(module, 0, [], { globals: oracleBox });
      await flushMicrotasks();
      const oracleOut = oracleBox.out;

      const emitBox = makeSandbox();
      await run(0, [], undefined, emitBox);
      await flushMicrotasks();
      const emittedOut = emitBox.out;

      expect(oracleValue).toBeUndefined();
      expect(emittedOut).toBe(oracleOut);
    });
  }

  it('emits parseable, CSP-safe code deterministically', () => {
    const module = lower(
      'let total = 0; for (let i = 0; i < 4; i++) total += i; out = total;',
    );
    const first = emit(module);
    const second = emit(module);
    expect(second).toBe(first);
    expect(first).not.toContain('eval(');
    expect(first).not.toContain('new Function');
    const parsed = parseSync('emitted.mjs', first, { sourceType: 'module' });
    expect(parsed.errors).toEqual([]);
  });

  it('derives the symbol arena from the build seed', () => {
    const module = lower(
      'let total = 0; for (let i = 0; i < 4; i++) total += i; out = total;',
    );
    const emitWith = (seed: number): string => {
      const graph = partitionModule(module, { seed, nodeCount: 1 });
      const compiled = compileRegisterModule(graph, { seed, fuse: true });
      return emitRegisterRuntime(compiled.program, { runtimeFnName: '__run', seed });
    };
    const first = emitWith(1);
    expect(emitWith(1)).toBe(first);
    expect(emitWith(2)).not.toBe(first);
  });

  it('emits mesh programs on the register runtime', () => {
    const module = lower(
      'let total = 0; for (let i = 0; i < 8; i++) total += i; out = total;',
    );
    const graph = partitionModule(module, { seed: SEED, nodeCount: 2 });
    const compiled = compileRegisterModule(graph, { seed: SEED, fuse: true });
    expect(compiled.program.functions[0]?.nodes?.length).toBeGreaterThan(1);
    const source = emitRegisterRuntime(compiled.program);
    expect(parseSync('mesh.mjs', source, { sourceType: 'module' }).errors).toEqual([]);
  });
});

const FAST_OUT = '__vmify_fast_out';

const FAST_CORPUS: readonly Fixture[] = [
  {
    name: 'arithmetic and branch',
    code: `globalThis.${FAST_OUT} = ((2 + 3 * 4) | 0) === 14 ? 'ok' : 'bad';`,
  },
  {
    name: 'loop',
    code: `let s = 0; for (let i = 0; i < 8; i++) s = (s + i) | 0; globalThis.${FAST_OUT} = s;`,
  },
  {
    name: 'closure',
    code: `function counter() { let n = 0; return () => ++n; } const c = counter(); globalThis.${FAST_OUT} = c() + c();`,
  },
  {
    name: 'class and super',
    code: `class A { constructor(v) { this.v = v; } read() { return this.v; } } class B extends A { constructor(v) { super(v + 1); } read() { return super.read() + 1; } } globalThis.${FAST_OUT} = new B(1).read();`,
  },
  {
    name: 'try catch',
    code: `let x = 1; try { x = 2; throw new RangeError('boom'); } catch (e) { x += e.message.length; } globalThis.${FAST_OUT} = x;`,
  },
  {
    name: 'rest and spread',
    code: `function f(a, ...rest) { return a + rest.length + [...rest].length; } const { a, ...o } = { a: 1, b: 2, c: 3 }; globalThis.${FAST_OUT} = f(1, 2, 3) + a + Object.keys(o).length;`,
  },
  {
    name: 'switch and for-of',
    code: `let s = ''; switch (2) { case 1: s = 'a'; break; case 2: s = 'b'; break; default: s = 'c'; } for (const x of [1, 2]) s += String(x); globalThis.${FAST_OUT} = s;`,
  },
  {
    name: 'async await',
    code: `async function bump(v) { return (await Promise.resolve(v)) + 1; } bump(1).then((v) => { globalThis.${FAST_OUT} = v; });`,
  },
  {
    name: 'bigint',
    code: `globalThis.${FAST_OUT} = (1n + 2n).toString();`,
  },
];

describe('fast end-to-end (V2-3b-2)', () => {
  for (const fixture of FAST_CORPUS) {
    it(`obfuscate(fast) matches native for ${fixture.name}`, async () => {
      delete (globalThis as Record<string, unknown>)[FAST_OUT];
      new Function(fixture.code)();
      await flushMicrotasks();
      const nativeOut = (globalThis as Record<string, unknown>)[FAST_OUT];
      delete (globalThis as Record<string, unknown>)[FAST_OUT];

      const result = obfuscate(fixture.code, {
        preset: 'fast',
        mode: 'full',
        sourceType: 'module',
        seed: SEED,
      });
      expect(result.metadata.pipelineVersion).toBe('v2');
      new Function(result.code)();
      await flushMicrotasks();
      expect((globalThis as Record<string, unknown>)[FAST_OUT]).toBe(nativeOut);
      delete (globalThis as Record<string, unknown>)[FAST_OUT];
    });
  }
});

describe('feature plugin support hook (V2-7c-1)', () => {
  it('emits plugin support before the program table', () => {
    const compiled = compile(lower('out = (1 + 2) | 0;'));
    const hook: RuntimeHooks = {
      emitRuntimeSupport: () => [
        { kind: 'expr', expr: { kind: 'lit', value: 'V2_7C1_MARKER' } },
      ],
    };
    const source = emitRegisterRuntime(compiled.program, {
      runtimeFnName: '__run',
      hooks: [hook],
    });
    const marker = source.indexOf('"V2_7C1_MARKER"');
    expect(marker).toBeGreaterThanOrEqual(0);
    expect(marker).toBeLessThan(source.indexOf('Uint16Array'));
  });
});

describe('shared runtime helpers (V2-7b)', () => {
  const CODE =
    'let total = 0; for (let i = 0; i < 8; i++) total = (total + i) | 0; out = total + "shared";';

  it('keeps fast literal and packed bundles free of the shared helper', () => {
    for (const packaging of ['literal', 'packed'] as const) {
      const source = obfuscate(CODE, {
        preset: 'fast',
        packaging,
        mode: 'full',
        sourceType: 'module',
        seed: SEED,
      }).code;
      expect(source, packaging).not.toContain('_$mx');
    }
  });

  it('declares the shared FNV mix exactly once', () => {
    const source = obfuscate(CODE, {
      preset: 'balanced',
      packaging: 'literal',
      mode: 'full',
      sourceType: 'module',
      seed: SEED,
    }).code;
    const declarations =
      source.match(/const [A-Za-z0-9_$]+ = function\([A-Za-z0-9_$]+, [A-Za-z0-9_$]+\) \{\n  return Math\.imul\(/g) ?? [];
    expect(declarations).toHaveLength(1);
  });
});
