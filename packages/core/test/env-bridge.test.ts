import { describe, expect, it } from 'vitest';
import { UnsupportedSyntaxError, obfuscate, prepareIR } from '../src/index.js';

async function importEsm(code: string): Promise<Record<string, unknown>> {
  const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  return (await import(url)) as Record<string, unknown>;
}

async function compileSelective(source: string, seed = 5): Promise<Record<string, unknown>> {
  return importEsm(obfuscate(source, { preset: 'balanced', seed }).code);
}

function expectTypeError(fn: () => unknown, message: RegExp): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toMatch(message);
    return;
  }
  throw new Error('expected the call to throw a TypeError');
}

describe('M2.5 selective env bridge', () => {
  it('writes outer let/var through compound assignments and destructuring in both directions', async () => {
    const mod = await compileSelective(`
      let a = 1;
      var b = 2;
      export function step() {
        "use vmify";
        a += 2;
        b++;
        [a, b] = [b, a];
        return a * 10 + b;
      }
      export function state() {
        "use vmify";
        return a * 10 + b;
      }
    `);
    const step = mod.step as () => number;
    const state = mod.state as () => number;
    expect(state()).toBe(12);
    expect(step()).toBe(33);
    expect(state()).toBe(33);
    expect(step()).toBe(45);
    expect(state()).toBe(45);
  });

  it('keeps exported outer bindings live across the bridge', async () => {
    const mod = await compileSelective(`
      export let n = 1;
      export function inc() {
        "use vmify";
        n += 10;
        return n;
      }
    `);
    expect(mod.n).toBe(1);
    expect((mod.inc as () => number)()).toBe(11);
    expect(mod.n).toBe(11);
  });

  it('turns outer const and import writes into a runtime TypeError', async () => {
    const immutable = await compileSelective(`
      const c = 1;
      export function setC() {
        "use vmify";
        c = 2;
      }
    `);
    expectTypeError(() => (immutable.setC as () => void)(), /Assignment to constant variable/);

    const imported = await compileSelective(`
      import { readFileSync } from 'node:fs';
      export function setImport() {
        "use vmify";
        readFileSync = 1;
      }
    `);
    expectTypeError(() => (imported.setImport as () => void)(), /Assignment to constant variable/);
  });

  it('keeps the class body name immutable but the outer class declaration writable', async () => {
    const inner = await compileSelective(`
      class Foo {
        static bar = function () {
          "use vmify";
          Foo = 1;
          return 2;
        };
      }
      export const instance = Foo;
    `);
    expectTypeError(() => (inner.instance as { bar(): number }).bar(), /Assignment to constant variable/);

    const outer = await compileSelective(`
      export class C {}
      export function replace() {
        "use vmify";
        C = 5;
      }
    `);
    expect((outer.replace as () => void)()).toBeUndefined();
    expect(outer.C).toBe(5);
  });

  it('passes an enclosing arguments object to an arrow target and keeps its strict errors', async () => {
    const mod = await compileSelective(`
      export function outer(a, b, c) {
        return (() => {
          "use vmify";
          return arguments.length + a;
        })();
      }
      export function callee(a) {
        return (() => {
          "use vmify";
          return arguments.callee;
        })(a);
      }
      export const obj = {
        tag: 100,
        both(x, y) {
          const arrow = () => {
            "use vmify";
            const inner = () => arguments[0] + arguments[1] + arguments.length;
            return this.tag + inner();
          };
          return arrow();
        },
      };
    `);
    expect((mod.outer as (a: number, b: number, c: number) => number)(1, 2, 3)).toBe(4);
    expect(() => (mod.callee as (a: number) => unknown)(1)).toThrowError(TypeError);
    expect((mod.obj as { both(x: number, y: number): number }).both(7, 8)).toBe(117);
  });

  it('keeps outer function-name scope bindings immutable', async () => {
    const mod = await compileSelective(`
      export const run = function self() {
        const inner = () => {
          "use vmify";
          self = 1;
        };
        return inner();
      };
    `);
    expectTypeError(() => (mod.run as () => void)(), /Assignment to constant variable/);
  });

  it('keeps returned VM closures live for outer writes after the target returns', async () => {
    const mod = await compileSelective(`
      export let count = 0;
      export function makeAdder(step) {
        "use vmify";
        return () => {
          count += step;
          return count;
        };
      }
    `);
    const add = (mod.makeAdder as (step: number) => () => number)(3);
    expect(add()).toBe(3);
    expect(mod.count).toBe(3);
    expect(add()).toBe(6);
    expect(mod.count).toBe(6);
  });

  it('leaves module-level arguments unresolved', async () => {
    const ref = await compileSelective(`
      export const g = () => { "use vmify"; return arguments; };
    `);
    expect(() => (ref.g as () => unknown)()).toThrowError(ReferenceError);

    const typeofArguments = await compileSelective(`
      export const t = () => { "use vmify"; return typeof arguments; };
    `);
    expect((typeofArguments.t as () => string)()).toBe('undefined');
  });

  it('avoids shadowing captured names in stub params, setters, and the runtime binding', async () => {
    const source = `
      let _0 = 10, __a = 20, __v = 30, __vmify_run = 5;
      export function read(x) {
        "use vmify";
        return _0 + __a + __v + __vmify_run + x;
      }
      export const arrow = () => {
        "use vmify";
        return _0 + __a;
      };
    `;
    const code = obfuscate(source, { preset: 'balanced', seed: 5 }).code;
    expect(code).toMatch(/\b__vmify_run_1\b/);
    const mod = await importEsm(code);
    expect((mod.read as (x: number) => number)(1)).toBe(66);
    expect((mod.arrow as () => number)()).toBe(30);

    // Enclosing function-scope shadowing of `__vmify_run` (not at module top level).
    const nestedSource = `
      export function wrap(__vmify_run) {
        const inner = () => {
          "use vmify";
          return __vmify_run + 1;
        };
        return inner();
      }
    `;
    const nestedCode = obfuscate(nestedSource, { preset: 'balanced', seed: 5 }).code;
    expect(nestedCode).toMatch(/\b__vmify_run_1\b/);
    const nestedMod = await importEsm(nestedCode);
    expect((nestedMod.wrap as (v: number) => number)(41)).toBe(42);
  });

  it('preserves outer TDZ reads and typeof semantics', async () => {
    await expect(
      importEsm(
        obfuscate(`
          export const early = (() => { "use vmify"; return x; })();
          let x = 5;
        `).code,
      ),
    ).rejects.toThrowError(ReferenceError);

    await expect(
      importEsm(
        obfuscate(`
          export const earlyTypeof = (() => { "use vmify"; return typeof x; })();
          let x = 5;
        `).code,
      ),
    ).rejects.toThrowError(ReferenceError);

    const mod = await compileSelective(`
      export const t = () => { "use vmify"; return typeof missingName; };
    `);
    expect((mod.t as () => string)()).toBe('undefined');
  });

  it('captures native for (let) per-iteration bindings by reference', async () => {
    const mod = await compileSelective(`
      export const fns = [];
      for (let i = 0; i < 3; i++) {
        fns.push(() => { "use vmify"; return i; });
      }
    `);
    expect((mod.fns as Array<() => number>).map((fn) => fn())).toEqual([0, 1, 2]);
  });

  it('keeps the bridge live across an await resumption', async () => {
    const mod = await compileSelective(`
      let state = 0;
      export async function step() {
        "use vmify";
        state += 1;
        await null;
        state += 1;
        return state;
      }
    `);
    expect(await (mod.step as () => Promise<number>)()).toBe(2);
  });

  it('emits non-configurable live accessors instead of a plain object', () => {
    const code = obfuscate(`
      let outer = 1;
      export function f() { "use vmify"; outer += 1; return outer; }
    `).code;
    expect(code).toContain('Object.defineProperties(Object.create(null)');
    expect(code).toContain('enumerable: true, configurable: false');
    expect(code).toMatch(/set:\s*[^\n]+=>/);
  });

  it('rejects with statements that enclose a target and direct eval inside a target', () => {
    expect(() =>
      prepareIR(
        `with ({ x: 1 }) { function f() { "use vmify"; return x; } }`,
        { sourceType: 'script' },
      ),
    ).toThrow(UnsupportedSyntaxError);

    expect(() =>
      prepareIR(`function f() { "use vmify"; return eval("1"); }`),
    ).toThrow(UnsupportedSyntaxError);

    expect(() =>
      prepareIR(`function g() { return obj.eval("1"); } function f() { "use vmify"; return 1; }`),
    ).not.toThrow();
    expect(() =>
      prepareIR(
        `with ({ x: 1 }) { globalThis.y = x; } function f() { "use vmify"; return 1; }`,
        { sourceType: 'script' },
      ),
    ).not.toThrow();
  });

  it('keeps fast selective writes live and rejects const writes through the v2 bridge', async () => {
    const live = await importEsm(
      obfuscate(
        `
        export let n = 1;
        export function inc() {
          "use vmify";
          n += 10;
          return n;
        }
      `,
        { preset: 'fast', seed: 5 },
      ).code,
    );
    expect((live.inc as () => number)()).toBe(11);
    expect(live.n).toBe(11);

    const asyncMod = await importEsm(
      obfuscate(
        `
        let state = 0;
        export async function step() {
          "use vmify";
          state += 1;
          await null;
          state += 1;
          return state;
        }
      `,
        { preset: 'fast', seed: 5 },
      ).code,
    );
    expect(await (asyncMod.step as () => Promise<number>)()).toBe(2);

    const immutable = await importEsm(
      obfuscate(
        `
        const c = 1;
        export function setC() {
          "use vmify";
          c = 2;
        }
      `,
        { preset: 'fast', seed: 5 },
      ).code,
    );
    expectTypeError(() => (immutable.setC as () => void)(), /Assignment to constant variable/);
  });

  it('serializes schema v3 capturedOuter with sorted names and assignability', () => {
    const prepared = prepareIR(`
      let writable = 1;
      const immutable = 2;
      export function f() {
        "use vmify";
        return writable + immutable;
      }
    `);
    expect(prepared.schemaVersion).toBe(3);
    expect(prepared.targets[0]!.capturedOuter).toEqual([
      { name: 'immutable', assignable: false },
      { name: 'writable', assignable: true },
    ]);
    expect(prepared.runtimeFnName).toBe('__vmify_run');
    expect(JSON.parse(JSON.stringify(prepared))).toEqual(prepared);
  });
});
