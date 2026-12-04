import { describe, expect, it } from 'vitest';
import { compileMeshModule } from '../src/backends/register.js';
import { buildDynamicSuperopPlan } from '../src/backends/dynamic-superops.js';
import type { BasicBlock, FunctionIR, ModuleIR } from '../src/ir/types.js';
import {
  DYNAMIC_SUPEROP_BASE,
  dynamicSuperopSpec,
} from '../src/isa/dynamic-superops.js';
import { buildEngineMaps } from '../src/isa/maps.js';
import { remapProgramOpcodes } from '../src/isa/remap.js';
import { Op, instructionSize } from '../src/isa/spec.js';
import { validateProgram } from '../src/isa/validate.js';
import { packProgram, unpackProgram } from '../src/pack/index.js';
import { analyzeProgram } from '../src/runtime/analysis.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';
import type { VmProgram } from '../src/runtime/types.js';
import { runVm } from '../src/runtime/vm.js';

const SEED = 7;

function hotFunction(): FunctionIR {
  return {
    id: 0,
    name: 'kernel',
    strict: true,
    isAsync: false,
    isArrow: false,
    usesArguments: false,
    isMappedArguments: false,
    paramCount: 0,
    totalParams: 0,
    localCount: 8,
    capturedCells: [],
    blocks: [
      {
        id: 0,
        loopDepth: 1,
        isHotLoop: true,
        ops: [
          { op: 'CONST', dst: 0, constIdx: 0 },
          { op: 'CONST', dst: 1, constIdx: 1 },
          { op: 'ADD_I32', dst: 2, a: 1, b: 0 },
          { op: 'SUB_I32', dst: 3, a: 2, b: 1 },
          { op: 'BIT_OR', dst: 4, a: 3, b: 1 },
        ],
        terminator: { op: 'JMP', targetBlock: 1 },
      },
      {
        id: 1,
        loopDepth: 0,
        isHotLoop: false,
        ops: [],
        terminator: { op: 'RET', valSlot: 4 },
      },
    ],
    exceptions: [],
  };
}

function moduleWith(fn: FunctionIR): ModuleIR {
  return {
    sourceType: 'module',
    strict: true,
    constants: [
      { kind: 'number', value: 5 },
      { kind: 'number', value: 10 },
    ],
    functions: [fn],
  };
}

function compile(overrides: Record<string, unknown> = {}): VmProgram {
  return compileMeshModule(moduleWith(hotFunction()), {
    nodeCount: 1,
    dynamicSuperops: true,
    seed: SEED,
    integrity: false,
    ...overrides,
  });
}

function countOps(program: VmProgram, opcode: number): number {
  let count = 0;
  for (const fn of program.functions) {
    let pc = 0;
    while (pc < fn.code.length) {
      if (fn.code[pc] === opcode) count++;
      pc += instructionSize(fn.code[pc]!, program.superops);
    }
  }
  return count;
}

describe('dynamic superop mining (M3.3a)', () => {
  it('fuses a hot-block ALU run and folds single-use intermediates into local temps', () => {
    const plan = buildDynamicSuperopPlan([hotFunction()], SEED);
    expect(plan.superops).toHaveLength(1);
    const spec = plan.superops[0]!;
    expect(spec.id).toBe(DYNAMIC_SUPEROP_BASE);
    // Slots 2 and 3 are single-use intermediates folded into _t0 and _t1.
    expect(spec.operands).toEqual(['R', 'R', 'R', 'R', 'W']);
    expect(spec.steps.map((step) => step.op)).toEqual([
      Op.ADD_I32,
      Op.SUB_I32,
      Op.BIT_OR,
    ]);
    expect(spec.steps[0]!.dst).toEqual({ kind: 'temp', index: 0 });
    expect(spec.steps[1]!.dst).toEqual({ kind: 'temp', index: 1 });
    expect(spec.steps[2]!.dst).toEqual({ kind: 'operand', index: 4 });
    const sites = plan.sites.get(0)!.get(0)!;
    expect(sites[0]!.start).toBe(2);
    expect(sites[0]!.length).toBe(3);
    expect(sites[0]!.words).toEqual([1, 0, 1, 1, 4]);
  });

  it('collapses a trailing MOV into the preceding temp producer and keeps live-out intermediates', () => {
    const fn: FunctionIR = {
      ...hotFunction(),
      blocks: [
        {
          id: 0,
          loopDepth: 1,
          isHotLoop: true,
          ops: [
            { op: 'CONST', dst: 0, constIdx: 0 },
            { op: 'CONST', dst: 1, constIdx: 1 },
            { op: 'ADD_I32', dst: 2, a: 1, b: 0 },
            { op: 'MOV', dst: 4, src: 2 },
            { op: 'SUB_I32', dst: 5, a: 4, b: 0 },
            { op: 'BIT_OR', dst: 6, a: 1, b: 0 },
          ],
          terminator: { op: 'JMP', targetBlock: 1 },
        },
        {
          id: 1,
          loopDepth: 0,
          isHotLoop: false,
          ops: [{ op: 'ADD_I32', dst: 7, a: 5, b: 6 }],
          terminator: { op: 'RET', valSlot: 7 },
        },
      ],
    };
    const program = compileMeshModule(moduleWith(fn), {
      nodeCount: 1,
      dynamicSuperops: true,
      seed: SEED,
      integrity: false,
    });
    expect(validateProgram(program)).toEqual([]);
    expect(runVm(program, 0, [])).toBe(25);
    const standalone = emitStandaloneRuntime(program, { runtimeFnName: '__run' });
    const run = new Function(`${standalone}\nreturn __run;`)() as (
      id: number,
      args: unknown[],
    ) => unknown;
    expect(run(0, [])).toBe(25);
  });

  it('ignores cold blocks and overlapping static idioms', () => {
    const cold = hotFunction();
    cold.blocks[0]!.isHotLoop = false;
    cold.blocks[0]!.loopDepth = 0;
    expect(buildDynamicSuperopPlan([cold], SEED).superops).toHaveLength(0);

    const jmpTail = hotFunction();
    jmpTail.blocks[0]!.ops = [
      { op: 'CONST', dst: 0, constIdx: 0 },
      { op: 'CONST', dst: 1, constIdx: 1 },
      { op: 'ADD_I32', dst: 2, a: 1, b: 0 },
      { op: 'ADD_I32', dst: 2, a: 2, b: 0 },
    ];
    expect(buildDynamicSuperopPlan([jmpTail], SEED).superops).toHaveLength(0);
  });

  it('permutes dynamic superop ids 128..135 per engine and seed without fixed points', () => {
    const mapsA = buildEngineMaps(SEED);
    const mapsB = buildEngineMaps(SEED + 1);
    for (const map of mapsA) {
      expect(new Set(map.enc).size).toBe(256);
      for (let id = 128; id < 136; id++) {
        expect(map.dec[map.enc[id]!]).toBe(id);
      }
    }
    const sliceA0 = mapsA[0]!.enc.slice(128, 136);
    const sliceA1 = mapsA[1]!.enc.slice(128, 136);
    const sliceB0 = mapsB[0]!.enc.slice(128, 136);
    expect(sliceA0).not.toEqual([128, 129, 130, 131, 132, 133, 134, 135]);
    expect(sliceA0).not.toEqual(sliceA1);
    expect(sliceA0).not.toEqual(sliceB0);
  });

  it('compiles, validates and runs the fused handler for all slot kinds', () => {
    const program = compile({ pi: true, engines: true });
    expect(program.superops).toHaveLength(1);
    expect(countOps(program, Op.ADD_I32)).toBe(0);
    expect(validateProgram(program)).toEqual([]);
    expect(runVm(program, 0, [])).toBe(15);
  });

  it('keeps the OFF path identical to the legacy encoding', () => {
    const off = compileMeshModule(moduleWith(hotFunction()), {
      nodeCount: 1,
      dynamicSuperops: false,
      seed: SEED,
      integrity: false,
    });
    expect(off.superops).toBeUndefined();
    expect(countOps(off, Op.ADD_I32)).toBe(1);
    expect(runVm(off, 0, [])).toBe(15);
  });

  it('round-trips packed programs through the explicit superop sidecar', () => {
    const program = compile({ engines: true, pi: true });
    const packed = packProgram(program, { seed: SEED });
    const unpacked = unpackProgram(packed);
    expect(unpacked.superops).toBeUndefined();
    expect(runVm(unpacked, 0, [], { superops: program.superops })).toBe(15);

    const standalone = emitStandaloneRuntime(program, { runtimeFnName: '__run' });
    const literalRun = new Function(`${standalone}\nreturn __run;`)() as (
      id: number,
      args: unknown[],
    ) => unknown;
    expect(literalRun(0, [])).toBe(15);

    const packedStandalone = emitStandaloneRuntime(program, {
      runtimeFnName: '__run',
      packed,
    });
    const packedRun = new Function(`${packedStandalone}\nreturn __run;`)() as typeof literalRun;
    expect(packedRun(0, [])).toBe(15);
  });

  it('runs remapped physical code with the engine map and table', () => {
    const program = compile({ engines: true, pi: true });
    const analysis = analyzeProgram(program);
    const maps = buildEngineMaps(SEED);
    const physical = remapProgramOpcodes(program, maps);
    expect(dynamicSuperopSpec(physical.superops, DYNAMIC_SUPEROP_BASE)).toBeDefined();
    expect(
      runVm(physical, 0, [], {
        engineMaps: maps.map((map) => map.dec),
        superops: program.superops,
      }),
    ).toBe(15);

    const emitted = emitStandaloneRuntime(physical, {
      runtimeFnName: '__run',
      analysis,
      maps,
      seed: SEED,
      superops: program.superops,
    });
    const physSuperopId = maps[0]!.enc[DYNAMIC_SUPEROP_BASE]!;
    expect(emitted).toContain(`case ${String(physSuperopId)}: { const _t0 =`);
    const run = new Function(`${emitted}\nreturn __run;`)() as (
      id: number,
      args: unknown[],
    ) => unknown;
    expect(run(0, [])).toBe(15);
  });

  it('validates fused operand words against the slot count', () => {
    const program = compile();
    const fn = program.functions[0]!;
    const tampered = new Uint16Array(fn.code);
    tampered[1] = 99;
    const issues = validateProgram({
      ...program,
      functions: [{ ...fn, code: tampered }],
    });
    expect(issues.some((issue) => issue.code === 'slot_out_of_range')).toBe(true);
  });
});
