import { parseSync } from 'oxc-parser';
import { afterEach, describe, expect, it } from 'vitest';
import { compileMeshModule, compileModule } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';

const OUT = '__vmify_mesh_out';

function lowerModule(code: string) {
  const parsed = parseSync('case.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error('fixture does not parse');
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function isPromise(value: unknown): value is Promise<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

async function runEmitted(program: ReturnType<typeof compileMeshModule>): Promise<unknown> {
  const runtimeCode = emitStandaloneRuntime(program, { runtimeFnName: '__mesh_run' });
  const factory = new Function(`${runtimeCode}\nreturn __mesh_run;`) as () => (
    id: number,
    args: unknown[],
    thisValue: unknown,
    env?: unknown,
  ) => unknown;
  const run = factory();
  const result = run(0, [], undefined, undefined);
  if (isPromise(result)) await result;
  return (globalThis as Record<string, unknown>)[OUT];
}

afterEach(() => {
  delete (globalThis as Record<string, unknown>)[OUT];
});

const CASES: { name: string; code: string; expected: unknown }[] = [
  {
    name: 'cross-node jump',
    code: `
      let s = 0;
      for (let i = 0; i < 8; i++) s += i * 3;
      ${OUT} = s;
    `,
    expected: 84,
  },
  {
    name: 'cross-node exception',
    code: `
      let s = 0;
      try {
        for (let i = 0; i < 8; i++) {
          if (i === 5) throw new Error("boom");
          s += i;
        }
      } catch (e) {
        s = -1;
      }
      ${OUT} = s;
    `,
    expected: -1,
  },
  {
    name: 'call and return across nodes',
    code: `
      function sum(n) {
        let s = 0;
        for (let i = 0; i < n; i++) s += i;
        return s;
      }
      let total = 0;
      for (let i = 0; i < 4; i++) total += sum(i + 1);
      ${OUT} = total;
    `,
    expected: 10,
  },
  {
    name: 'await inside a loop',
    code: `
      let s = 0;
      for (let i = 0; i < 4; i++) s += await Promise.resolve(i + 1);
      ${OUT} = s;
    `,
    expected: 10,
  },
];

describe('mesh standalone emitter (M2.0)', () => {
  for (const item of CASES) {
    it(`runs emitted mesh code: ${item.name}`, async () => {
      (globalThis as Record<string, unknown>)[OUT] = undefined;
      const program = compileMeshModule(lowerModule(item.code));
      expect(program.functions.some((fn) => fn.nodes !== undefined)).toBe(true);
      await expect(runEmitted(program)).resolves.toBe(item.expected);
    });
  }

  it('keeps single-node output free of mesh fields', () => {
    const program = compileModule(lowerModule('out = 1 + 2;'));
    const emitted = emitStandaloneRuntime(program, { runtimeFnName: '__mesh_run' });
    expect(emitted).not.toContain('n:[');
    expect(emitted).not.toContain('_nz');
  });
});
