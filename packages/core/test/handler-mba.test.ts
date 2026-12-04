import { describe, expect, it } from 'vitest';
import { compileModule } from '../src/backends/register.js';
import type { ModuleIR } from '../src/ir/types.js';
import { Op } from '../src/isa/spec.js';
import { detectRuntimeFeatures } from '../src/runtime/features.js';
import { buildOpcodeArmMap } from '../src/runtime/emit/cases.js';
import { int32Expression } from '../src/runtime/emit/mba.js';
import { formatMergedArm, selectMergeGroups } from '../src/runtime/emit/merge.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';
import type { VmFunction, VmProgram } from '../src/runtime/types.js';
import { runVm } from '../src/runtime/vm.js';

const EDGES = [0, 1, -1, 2, -2, 0x7fffffff, -0x80000000, 0x55555555, -0x55555556];

function canonical(op: number, x: number, y: number): number {
  switch (op) {
    case Op.ADD_I32:
      return (x + y) | 0;
    case Op.SUB_I32:
      return (x - y) | 0;
    case Op.BIT_XOR:
      return x ^ y;
    default:
      throw new Error('unexpected op');
  }
}

function evaluate(expression: string): (x: number, y: number) => number {
  return new Function('x', 'y', `return ${expression};`) as (x: number, y: number) => number;
}

describe('handler MBA (M3.3b)', () => {
  it('keeps ADD/SUB/XOR bit-identical on edges and 1,000 seeded pairs', () => {
    for (const op of [Op.ADD_I32, Op.SUB_I32, Op.BIT_XOR]) {
      const expression = int32Expression(op, 'x', 'y', { enabled: true, seed: 1 })!;
      expect(expression).not.toBe(int32Expression(op, 'x', 'y')!);
      const run = evaluate(expression);
      for (const x of EDGES) {
        for (const y of EDGES) expect(run(x, y)).toBe(canonical(op, x, y));
      }
      let state = 0x12345678;
      for (let index = 0; index < 1000; index++) {
        state = Math.imul(state ^ (state >>> 13), 0x5bd1e995) >>> 0;
        const x = state | 0;
        state = Math.imul(state ^ (state >>> 15), 0x27d4eb2d) >>> 0;
        const y = state | 0;
        expect(run(x, y)).toBe(canonical(op, x, y));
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

  it('keeps one case label per physical id in a shared block', () => {
    const arm = formatMergedArm([Op.ADD_I32, Op.SUB_I32], (op) => op + 100);
    expect(arm.startsWith('case 102: case 103:')).toBe(true);
    expect(arm).toContain('_p === 102');
    expect(arm).toContain('pc += 4');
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
