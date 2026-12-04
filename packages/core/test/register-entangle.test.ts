import { describe, expect, it } from 'vitest';
import { emitRegisterRuntime } from '../src/arch/register/emitter.js';
import type { ModuleIR } from '../src/ir/types.js';
import { Op, instructionSize } from '../src/isa/spec.js';
import { buildEngineMaps } from '../src/isa/maps.js';
import { remapProgramOpcodes } from '../src/isa/remap.js';
import { analyzeProgram } from '../src/runtime/analysis.js';
import { buildChaosPlans } from '../src/runtime/chaos/plans.js';
import type { VmProgram } from '../src/runtime/types.js';
import { runVm } from '../src/runtime/vm.js';
import { runRegisterPipeline } from '../src/pipeline/register.js';
import type { PipelineRecipe } from '../src/pipeline/presets.js';

/**
 * `V2-5b` boundary entanglement. The synthetic cold block ends in a cross-node
 * `JMP` with one trailing `ADD_I32`, so pass A can commit engine 4 and pass B
 * can move the op into its `prog`.
 */

const SEED = 1;

const MODULE: ModuleIR = {
  sourceType: 'module',
  strict: true,
  constants: [
    { kind: 'number', value: 5 },
    { kind: 'number', value: 7 },
  ],
  functions: [
    {
      id: 0,
      name: 'candidate',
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
            { op: 'ADD_I32', dst: 2, a: 1, b: 0 },
          ],
          terminator: { op: 'JMP', targetBlock: 1 },
        },
        {
          id: 1,
          loopDepth: 0,
          isHotLoop: false,
          ops: [],
          terminator: { op: 'RET', valSlot: 2 },
        },
      ],
      exceptions: [],
    },
  ],
};

const RECIPE: PipelineRecipe = {
  version: 'v2',
  nodeCount: 2,
  fuse: true,
  dynamicSuperops: false,
  slotPermutation: true,
  engines: true,
  chaos: true,
};

function compile(entangled: boolean) {
  const plans = buildChaosPlans(SEED, [4]);
  const pipeline = runRegisterPipeline(MODULE, RECIPE, {
    seed: SEED,
    nodeCount: 2,
    slotPermutation: true,
    engines: true,
    chaos: {
      seed: SEED,
      maxHops: 1,
      engines: [4],
      budgetBytes: 4096,
      boundaryEntanglement: entangled,
      plans,
    },
  });
  return { ...pipeline, plans };
}

function countOp(program: VmProgram, opcode: number): number {
  let count = 0;
  for (const fn of program.functions) {
    const codes = fn.nodes === undefined ? [fn.code] : fn.nodes.map((node) => node.code);
    for (const code of codes) {
      let pc = 0;
      while (pc < code.length) {
        if (code[pc] === opcode) count++;
        pc += instructionSize(code[pc]!);
      }
    }
  }
  return count;
}

describe('register boundary entanglement (V2-5b)', () => {
  it('moves the trailing Int32 op into the engine 4 tail', () => {
    const plain = compile(false);
    const entangled = compile(true);

    expect(plain.chaosAssignments?.some((entry) => entry.hijacked)).toBe(false);
    expect(entangled.chaosAssignments).toEqual([
      {
        fnId: 0,
        edgeKey: '0:0:g0',
        blockId: 0,
        engines: [4],
        hijacked: true,
      },
    ]);
    expect(countOp(plain.compilation.program, Op.ADD_I32)).toBe(1);
    expect(countOp(entangled.compilation.program, Op.ADD_I32)).toBe(0);
  });

  it('keeps logical, physical and emitted execution equal', async () => {
    const { compilation, plans } = compile(true);
    const program = compilation.program;
    const expected = runVm(program, 0, [], { chaosPlans: plans });
    expect(expected).toBe(12);

    const maps = buildEngineMaps(SEED);
    const physical = remapProgramOpcodes(program, maps);
    const physicalValue = runVm(physical, 0, [], {
      chaosPlans: plans,
      engineMaps: maps.map((map) => map.dec),
    });
    expect(physicalValue).toBe(expected);

    const source = emitRegisterRuntime(physical, {
      runtimeFnName: '__run',
      seed: SEED,
      analysis: analyzeProgram(program),
      maps,
      chaosPlans: plans,
    });
    const runner = new Function(`${source}\nreturn __run;`)() as (
      id: number,
      args: readonly unknown[],
    ) => unknown;
    expect(runner(0, [])).toBe(expected);
  });

  it('is deterministic for the same seed', () => {
    const first = compile(true);
    const second = compile(true);
    expect(second.compilation.program).toEqual(first.compilation.program);
    expect(second.chaosAssignments).toEqual(first.chaosAssignments);
  });
});
