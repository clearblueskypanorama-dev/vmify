import { describe, expect, it } from 'vitest';
import { obfuscate } from '../src/index.js';

const OUT = '__vmify_preset_out';

function runCode(code: string): unknown {
  new Function(`${code}`)();
  return (globalThis as Record<string, unknown>)[OUT];
}

const CORPUS: { name: string; code: string; expected: unknown }[] = [
  {
    name: 'loop with property access',
    code: `
      const row = { x: 3 };
      let s = 0;
      for (let i = 0; i < 8; i++) s = (s + row.x + i) | 0;
      globalThis.${OUT} = s;
    `,
    expected: 52,
  },
  {
    name: 'closures and recursion',
    code: `
      function makeCounter(base) {
        let n = 0;
        return (step) => {
          n += step;
          return base + n;
        };
      }
      function sum(n) {
        return n <= 0 ? 0 : n + sum(n - 1);
      }
      const counter = makeCounter(10);
      globalThis.${OUT} = [counter(1), counter(2), counter(3), sum(4)];
    `,
    expected: [11, 13, 16, 10],
  },
  {
    name: 'try/catch/finally',
    code: `
      let log = "";
      try {
        for (let i = 0; i < 5; i++) {
          if (i === 3) throw new Error("x");
          log += i;
        }
      } catch (e) {
        log += "|" + e.message;
      } finally {
        log += "|f";
      }
      globalThis.${OUT} = log;
    `,
    expected: '012|x|f',
  },
  {
    name: 'classes and super',
    code: `
      class Base {
        constructor(v) { this.v = v; }
        double() { return this.v * 2; }
      }
      class Child extends Base {
        constructor(v) { super(v + 1); }
        triple() { return this.double() + this.v; }
      }
      globalThis.${OUT} = new Child(4).triple();
    `,
    expected: 15,
  },
  {
    name: 'for-of break closes the iterator',
    code: `
      let s = 0;
      for (const x of [1, 2, 3, 4]) {
        if (x === 3) break;
        s += x;
      }
      globalThis.${OUT} = s;
    `,
    expected: 3,
  },
];

describe('preset-driven mesh synthesis (M2.2)', () => {
  for (const preset of ['fast', 'balanced', 'hardened'] as const) {
    for (const packaging of ['literal', 'packed'] as const) {
      for (const item of CORPUS) {
        it(`${preset}/${packaging} executes: ${item.name}`, () => {
          delete (globalThis as Record<string, unknown>)[OUT];
          const result = obfuscate(item.code, {
            preset,
            mode: 'full',
            packaging,
            seed: 5,
          });
          expect(runCode(result.code)).toEqual(item.expected);
          delete (globalThis as Record<string, unknown>)[OUT];
        });
      }
    }
  }

  it('routes fast literal through the v2 register pipeline', () => {
    const result = obfuscate(CORPUS[0]!.code, { preset: 'fast', mode: 'full', seed: 1 });
    expect(result.metadata.pipelineVersion).toBe('v2');
    expect(result.code).not.toContain('y:[');
    expect(result.code).not.toContain('_z === ');
    expect(result.code).not.toContain('_vf');
  });

  it('emits permutations, engines and digests for balanced literal output', () => {
    const result = obfuscate(CORPUS[0]!.code, {
      preset: 'balanced',
      mode: 'full',
      packaging: 'literal',
      seed: 1,
    });
    expect(result.metadata.pipelineVersion).toBe('v2');
    expect(result.code).toMatch(/y:\s*\[/);
    expect(result.code).toContain('_$V');
    expect(result.code).toContain('_$vf');
  });

  it('changes the permutation with the seed but keeps execution stable', () => {
    const run = (seed: number) =>
      obfuscate(CORPUS[1]!.code, {
        preset: 'balanced',
        mode: 'full',
        packaging: 'literal',
        seed,
      }).code;
    const a = run(1);
    const b = run(2);
    expect(a).not.toBe(b);
    expect(a.match(/y:\[/g)?.length).toBe(b.match(/y:\[/g)?.length);
  });

  it('keeps preset bytes when the default profile is passed explicitly', () => {
    for (const preset of ['balanced', 'hardened'] as const) {
      const base = obfuscate(CORPUS[0]!.code, {
        preset,
        mode: 'full',
        packaging: 'packed',
        seed: 9,
      });
      const explicit = obfuscate(CORPUS[0]!.code, {
        preset,
        mode: 'full',
        packaging: 'packed',
        seed: 9,
        profile: {},
      });
      expect(explicit.code).toBe(base.code);
      expect(explicit.metadata.profile).toEqual(base.metadata.profile);
    }
  });

  it('accepts nodeCount in range and rejects out-of-range values', () => {
    expect(() => obfuscate(CORPUS[0]!.code, { preset: 'balanced', nodeCount: 1 })).not.toThrow();
    expect(() => obfuscate(CORPUS[0]!.code, { preset: 'balanced', nodeCount: 16 })).not.toThrow();
    expect(() => obfuscate(CORPUS[0]!.code, { preset: 'hardened', nodeCount: 32 })).not.toThrow();
    expect(() => obfuscate(CORPUS[0]!.code, { preset: 'balanced', nodeCount: 0 })).toThrow(
      /nodeCount/,
    );
    expect(() => obfuscate(CORPUS[0]!.code, { preset: 'balanced', nodeCount: 17 })).toThrow(
      /nodeCount/,
    );
    expect(() => obfuscate(CORPUS[0]!.code, { preset: 'hardened', nodeCount: 33 })).toThrow(
      /nodeCount/,
    );
    expect(() => obfuscate(CORPUS[0]!.code, { preset: 'fast', nodeCount: 3 })).toThrow(/nodeCount/);
  });

  it('keeps selective stubs working through the mesh path', () => {
    const source = `
      let outer = 2;
      export function add(x) {
        "use vmify";
        let s = 0;
        for (let i = 0; i < x; i++) s += outer + i;
        return s;
      }
      globalThis.${OUT} = add(3);
    `;
    delete (globalThis as Record<string, unknown>)[OUT];
    const result = obfuscate(source, { preset: 'balanced', seed: 3 });
    new Function(result.code.replace(/\bexport\s+/g, ''))();
    expect((globalThis as Record<string, unknown>)[OUT]).toBe(9);
    delete (globalThis as Record<string, unknown>)[OUT];
  });

  it('keeps multiple selective targets valid after id relocation', () => {
    const source = `
      function helper(x) {
        "use vmify";
        let s = 0;
        for (let i = 0; i < x; i++) s = (s + i) | 0;
        return s;
      }
      export function a(n) {
        "use vmify";
        return helper(n) + 1;
      }
      export function b(n) {
        "use vmify";
        return a(n) * 2;
      }
      globalThis.${OUT} = b(3);
    `;
    delete (globalThis as Record<string, unknown>)[OUT];
    const result = obfuscate(source, { preset: 'balanced', seed: 4 });
    new Function(result.code.replace(/\bexport\s+/g, ''))();
    expect((globalThis as Record<string, unknown>)[OUT]).toBe(8);
    delete (globalThis as Record<string, unknown>)[OUT];
  });
});
