import { describe, expect, it } from 'vitest';
import { compileModule } from '../src/backends/register.js';
import { obfuscate } from '../src/index.js';
import type { ModuleIR } from '../src/ir/types.js';
import { Op } from '../src/isa/spec.js';
import { detectRuntimeFeatures } from '../src/runtime/features.js';
import { buildOpcodeArmMap } from '../src/runtime/emit/cases.js';
import { int32Expression, mbaVariantCount } from '../src/runtime/codegen/mba.js';
import { formatMergedArm, selectMergeGroups } from '../src/runtime/codegen/merge.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';
import type { VmFunction, VmProgram } from '../src/runtime/types.js';
import { runVm } from '../src/runtime/vm.js';

const EDGES = [0, 1, -1, 2, -2, 0x7fffffff, -0x80000000, 0x55555555, -0x55555556];
const COERCION_VALUES: readonly unknown[] = [
  0,
  -0,
  1.6,
  1.9,
  -2.7,
  NaN,
  Infinity,
  -Infinity,
  2 ** 31,
  -(2 ** 31) - 1,
  undefined,
  null,
  true,
  false,
  '10',
  '3',
  '',
  'abc',
];

function canonical(op: number, x: unknown, y: unknown): unknown {
  switch (op) {
    case Op.ADD_I32:
      return ((x as number) + (y as number)) | 0;
    case Op.SUB_I32:
      return ((x as number) - (y as number)) | 0;
    case Op.BIT_XOR:
      return (x as number) ^ (y as number);
    default:
      throw new Error('unexpected op');
  }
}

function evaluate(expression: string): (x: unknown, y: unknown) => unknown {
  return new Function('x', 'y', `return ${expression};`) as (x: unknown, y: unknown) => unknown;
}

describe('handler MBA (M3.3b)', () => {
  it('keeps every ADD/SUB/XOR variant bit-identical on edges, coercions and 1,000 seeded pairs', () => {
    for (const op of [Op.ADD_I32, Op.SUB_I32, Op.BIT_XOR]) {
      const count = mbaVariantCount(op);
      expect(count).toBeGreaterThanOrEqual(2);
      for (let variantIndex = 1; variantIndex <= count; variantIndex++) {
        const expression = int32Expression(op, 'x', 'y', { enabled: true, variantIndex })!;
        expect(expression).not.toBe(int32Expression(op, 'x', 'y')!);
        const run = evaluate(expression);
        for (const x of EDGES) {
          for (const y of EDGES) expect(run(x, y)).toBe(canonical(op, x, y));
        }
        for (const x of COERCION_VALUES) {
          for (const y of COERCION_VALUES) {
            expect(run(x, y)).toBe(canonical(op, x, y));
          }
        }
        if (op === Op.BIT_XOR) {
          expect(run(1n, 2n)).toBe(3n);
          expect(run(-5n, 3n)).toBe(-5n ^ 3n);
          expect(() => run(1n, 2)).toThrow(TypeError);
        }
        let calls = 0;
        const box = {
          valueOf() {
            calls += 1;
            return 7;
          },
        };
        expect(run(box, 3)).toBe(canonical(op, 7, 3));
        expect(calls).toBe(1);

        let state = 0x12345678 ^ variantIndex;
        for (let index = 0; index < 1000; index++) {
          state = Math.imul(state ^ (state >>> 13), 0x5bd1e995) >>> 0;
          const x = state | 0;
          state = Math.imul(state ^ (state >>> 15), 0x27d4eb2d) >>> 0;
          const y = state | 0;
          expect(run(x, y)).toBe(canonical(op, x, y));
        }
      }
    }
  });

  it('selects a non-canonical variant only when the flag is on', () => {
    const features = detectRuntimeFeatures({ functions: [] }, new Set([Op.ADD_I32]));
    const plain = buildOpcodeArmMap(features).get(Op.ADD_I32)!;
    const mba = buildOpcodeArmMap(features, { enabled: true, seed: 1 }).get(Op.ADD_I32)!;
    expect(mba).not.toBe(plain);
    expect(mba).toContain('&');
  });

  it('keeps standalone ADD/SUB/XOR results equal to runVm', () => {
    const module: ModuleIR = {
      sourceType: 'module',
      strict: true,
      constants: [
        { kind: 'number', value: 5 },
        { kind: 'number', value: 7 },
      ],
      functions: [
        {
          id: 0,
          name: 'arith',
          strict: true,
          isAsync: false,
          isArrow: false,
          usesArguments: false,
          isMappedArguments: false,
          paramCount: 0,
          totalParams: 0,
          localCount: 4,
          capturedCells: [],
          blocks: [
            {
              id: 0,
              loopDepth: 0,
              isHotLoop: false,
              ops: [
                { op: 'CONST', dst: 0, constIdx: 0 },
                { op: 'CONST', dst: 1, constIdx: 1 },
                { op: 'ADD_I32', dst: 2, a: 0, b: 1 },
                { op: 'SUB_I32', dst: 2, a: 2, b: 1 },
                { op: 'BIT_XOR', dst: 2, a: 2, b: 0 },
              ],
              terminator: { op: 'RET', valSlot: 2 },
            },
          ],
          exceptions: [],
        },
      ],
    };
    const program = compileModule(module);
    const expected = runVm(program, 0, []);
    const code = emitStandaloneRuntime(program, {
      runtimeFnName: '__run',
      handlerMba: true,
      seed: 1,
    });
    const run = new Function(`${code}\nreturn __run;`)() as (
      id: number,
      args: unknown[],
    ) => unknown;
    expect(run(0, [])).toBe(expected);
  });
});

describe('merged handlers (M3.3b)', () => {
  it('groups 2-3 same-signature cold ops deterministically', () => {
    const ops = [Op.ADD_I32, Op.SUB_I32, Op.BIT_AND, Op.BIT_OR];
    const first = selectMergeGroups(ops, 1);
    const second = selectMergeGroups(ops, 1);
    expect(first).toEqual(second);
    expect(first.length).toBeGreaterThan(0);
    for (const group of first) {
      expect(group.length).toBeGreaterThanOrEqual(2);
      expect(group.length).toBeLessThanOrEqual(3);
    }
    expect(selectMergeGroups([Op.RET, Op.JMP], 1)).toEqual([]);
  });

  it('keeps one case label per physical id in a shared block and preserves MBA', () => {
    const plain = formatMergedArm([Op.ADD_I32, Op.SUB_I32], (op) => op + 100, false);
    expect(plain.startsWith('case 102: case 103:')).toBe(true);
    expect(plain).toContain('_p === 102');
    expect(plain).toContain('pc += 4');

    const withMba = formatMergedArm([Op.ADD_I32, Op.SUB_I32], (op) => op + 100, false, {
      enabled: true,
      seed: 1,
    });
    expect(withMba).not.toBe(plain);
    expect(withMba).toContain('typeof _x === "number"');

    const wkArm = formatMergedArm([Op.CONST, Op.LOAD_GLOBAL], (op) => op + 200, false);
    expect(wkArm).toContain('pc += 3');
    expect(wkArm).toContain('_lg(ctx, k[_a])');

    const perCallArm = formatMergedArm([Op.CONST, Op.LOAD_GLOBAL], (op) => op + 200, true);
    expect(perCallArm).toContain('_ck(f, _a)');
    expect(perCallArm).not.toContain('k[_a]');
  });

  it('emits merged arms in real hardened output and preserves semantics', () => {
    const source = `
      function calc(a, b, flag) {
        let x = (a + b) | 0;
        let y = (x - b) | 0;
        let z = x ^ y;
        let obj = { k: 1 };
        let has = (flag ? "missing" : "k") in obj;
        return [x, y, z, has ? -a : +b, !flag, ~a];
      }
      globalThis.__m33_merge_out = [
        calc(5, 7, false),
        calc(1.6, 1.6, true),
        calc("10", 2, false),
      ];
    `;
    const result = obfuscate(source, {
      preset: 'hardened',
      mode: 'full',
      seed: 1,
      packaging: 'literal',
    });
    expect(result.code).toMatch(/case \d+:\s*case \d+:\s*\{?\s*(?:const )?\w+ = \w+\[\w+\]/);
    new Function(result.code)();
    const out = (globalThis as Record<string, unknown>).__m33_merge_out;
    delete (globalThis as Record<string, unknown>).__m33_merge_out;
    expect(out).toEqual([
      [12, 5, 9, -5, true, -6],
      [3, 1, 2, 1.6, false, -2],
      [102, 100, 2, -10, true, -11],
    ]);
  });

  it('emits fallthrough case labels for data-engine arms', () => {
    const code = new Uint16Array([
      Op.ADD_I32,
      0,
      1,
      2,
      Op.SUB_I32,
      0,
      1,
      2,
      Op.RET,
      2,
    ]);
    const fn: VmFunction = {
      code,
      consts: [],
      slotCount: 3,
      paramCount: 0,
      capturedSlots: [],
      nodes: [{ nodeId: 0, code, consts: [], blocks: [], handlers: [], engine: 1 }],
      isAsync: false,
      isArrow: false,
    };
    const program: VmProgram = { functions: [fn] };
    const emitted = emitStandaloneRuntime(program, {
      runtimeFnName: '__run',
      mergedHandlers: true,
      seed: 1,
    });
    expect(emitted).toMatch(/case \d+: case \d+: \{ const _p = c\[pc\]/);
  });
});
