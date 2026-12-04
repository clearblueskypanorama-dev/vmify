import { describe, expect, it } from 'vitest';
import {
  compileMeshModule,
  type MeshCompileOptions,
} from '../src/backends/register.js';
import type { BasicBlock, FunctionIR, ModuleIR } from '../src/ir/types.js';
import { Op, instructionSize } from '../src/isa/spec.js';
import { findEntangleCandidates } from '../src/mesh/entangle.js';
import { packProgram } from '../src/pack/index.js';
import { runInvertibleDag } from '../src/runtime/chaos/invertible.js';
import { buildChaosPlans } from '../src/runtime/chaos/plans.js';
import { spineStepEnd } from '../src/runtime/chaos/spine.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';
import type { VmProgram } from '../src/runtime/types.js';
import { runVm } from '../src/runtime/vm.js';

const SEED = 1;

function syntheticFunction(): FunctionIR {
  return {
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
  };
}

function syntheticModule(): ModuleIR {
  return {
    sourceType: 'module',
    strict: true,
    constants: [
      { kind: 'number', value: 5 },
      { kind: 'number', value: 7 },
    ],
    functions: [syntheticFunction()],
  };
}

function cloneFunction(fn: FunctionIR): FunctionIR {
  return structuredClone(fn);
}

function countOps(program: VmProgram, opcode: number): number {
  let count = 0;
  for (const fn of program.functions) {
    const codes =
      fn.nodes === undefined || fn.nodes.length === 0
        ? [fn.code]
        : fn.nodes.map((node) => node.code);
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

function compileEntangled(overrides: Partial<MeshCompileOptions> = {}): {
  program: VmProgram;
  plans: ReadonlyMap<number, unknown>;
} {
  const plans = buildChaosPlans(SEED);
  const program = compileMeshModule(syntheticModule(), {
    nodeCount: 2,
    classify: (block: BasicBlock) => (block.id === 0 ? 0 : 1),
    pi: false,
    chaos: true,
    chaosMaxHops: 1,
    chaosPlan: [4],
    chaosPlans: plans,
    boundaryEntanglement: true,
    integrity: false,
    seed: SEED,
    ...overrides,
  });
  return { program, plans };
}

function firstHop(program: VmProgram) {
  return program.functions[0]!.chaos![0]!.hops[0]!;
}

describe('Kerckhoffs Judo candidates (M3.2c)', () => {
  it('tags a cold cross-node jump with up to two trailing Int32 ops', () => {
    const fn = syntheticFunction();
    const candidates = findEntangleCandidates(
      fn,
      new Map([
        [0, 0],
        [1, 1],
      ]),
    );
    const candidate = candidates.get(0);
    expect(candidate).toBeDefined();
    expect(candidate!.opIndices).toEqual([2]);
    expect(candidate!.ops).toEqual([{ op: 'ADD_I32', dst: 2, a: 1, b: 0 }]);
  });

  it('keeps only the last two trailing ops', () => {
    const fn = syntheticFunction();
    fn.blocks[0]!.ops.push({ op: 'BIT_XOR', dst: 3, a: 0, b: 1 });
    const candidate = findEntangleCandidates(
      fn,
      new Map([
        [0, 0],
        [1, 1],
      ]),
    ).get(0);
    expect(candidate!.opIndices).toEqual([2, 3]);
    expect(candidate!.ops.map((op) => op.op)).toEqual(['ADD_I32', 'BIT_XOR']);
  });

  it('excludes hot blocks, try ranges, conditional jumps and non-Int32 tails', () => {
    const assignments = new Map([
      [0, 0],
      [1, 1],
    ]);

    const hot = syntheticFunction();
    hot.blocks[0]!.isHotLoop = true;
    expect(findEntangleCandidates(hot, assignments).size).toBe(0);

    const loop = syntheticFunction();
    loop.blocks[0]!.loopDepth = 1;
    expect(findEntangleCandidates(loop, assignments).size).toBe(0);

    const guarded = syntheticFunction();
    guarded.exceptions.push({
      tryStartBlock: 0,
      tryEndBlock: 0,
      catchBlock: 1,
      catchSlot: null,
      finallyBlock: null,
    });
    expect(findEntangleCandidates(guarded, assignments).size).toBe(0);

    const conditional = syntheticFunction();
    conditional.blocks[0]!.terminator = {
      op: 'JMP_IF_FALSE',
      condSlot: 0,
      thenBlock: 1,
      elseBlock: 1,
    };
    expect(findEntangleCandidates(conditional, assignments).size).toBe(0);

    const impure = syntheticFunction();
    impure.blocks[0]!.ops[2] = { op: 'MOV', dst: 2, src: 1 };
    expect(findEntangleCandidates(impure, assignments).size).toBe(0);

    const sameNode = findEntangleCandidates(
      syntheticFunction(),
      new Map([
        [0, 0],
        [1, 0],
      ]),
    );
    expect(sameNode.size).toBe(0);
  });
});

describe('Kerckhoffs Judo two-pass assembly (M3.2c)', () => {
  it('moves the op into the engine 4 tail and preserves semantics', () => {
    const plain = compileEntangled({ boundaryEntanglement: false });
    expect(runVm(plain.program, 0, [], { chaosPlans: plain.plans })).toBe(12);
    expect(countOps(plain.program, Op.ADD_I32)).toBe(1);
    expect(firstHop(plain.program).prog.length).toBe(
      spineStepEnd(firstHop(plain.program).prog, 10),
    );

    const entangled = compileEntangled();
    expect(runVm(entangled.program, 0, [], { chaosPlans: entangled.plans })).toBe(12);
    expect(countOps(entangled.program, Op.ADD_I32)).toBe(0);
    const hop = firstHop(entangled.program);
    expect(hop.prog.length).toBe(spineStepEnd(hop.prog, 10) + 6 + 7);
  });

  it('reproduces bytes deterministically', () => {
    expect(compileEntangled().program).toEqual(compileEntangled().program);
  });

  it('forces pass A layouts when π is enabled', () => {
    const entangled = compileEntangled({ pi: true });
    expect(runVm(entangled.program, 0, [], { chaosPlans: entangled.plans })).toBe(12);
    expect(entangled.program.functions[0]!.nodes![0]!.permutation).toBeDefined();
    const hop = firstHop(entangled.program);
    expect(hop.prog.length).toBe(spineStepEnd(hop.prog, 10) + 6 + 7);
  });

  it('falls back to pass A without double-applying the op', () => {
    const fallback = compileEntangled({ meshDisablePassB: true });
    expect(runVm(fallback.program, 0, [], { chaosPlans: fallback.plans })).toBe(12);
    expect(countOps(fallback.program, Op.ADD_I32)).toBe(1);
    const hop = firstHop(fallback.program);
    expect(hop.prog.length).toBe(spineStepEnd(hop.prog, 10));
  });

  it('loses the result when the hijack tail is bypassed', () => {
    const entangled = compileEntangled();
    const truncated: VmProgram = {
      functions: entangled.program.functions.map((fn) => ({
        ...fn,
        ...(fn.chaos === undefined
          ? {}
          : {
              chaos: fn.chaos.map((edge) => ({
                hops: edge.hops.map((hop) => ({
                  ...hop,
                  prog: hop.prog.slice(0, spineStepEnd(hop.prog, 10)),
                })),
              })),
            }),
      })),
    };
    expect(runVm(truncated, 0, [], { chaosPlans: entangled.plans })).not.toBe(12);
  });

  it('matches the standalone literal and packed runtimes', () => {
    const entangled = compileEntangled();
    const literal = emitStandaloneRuntime(entangled.program, {
      runtimeFnName: '__run',
      chaosPlans: entangled.plans,
    });
    const packed = emitStandaloneRuntime(entangled.program, {
      runtimeFnName: '__run',
      chaosPlans: entangled.plans,
      packed: packProgram(entangled.program, { seed: SEED }),
    });
    const literalRun = new Function(`${literal}\nreturn __run;`)() as (
      id: number,
      args: unknown[],
      thisValue: unknown,
      env?: unknown,
    ) => unknown;
    const packedRun = new Function(`${packed}\nreturn __run;`)() as typeof literalRun;
    expect(literalRun(0, [], undefined, {})).toBe(12);
    expect(packedRun(0, [], undefined, {})).toBe(12);
  });

  it('commits pass B in multi-function modules that contain CALL_DIRECT to fnId >= 1', () => {
    const caller: FunctionIR = {
      id: 0,
      name: 'caller',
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
            { op: 'CALL_DIRECT', dst: 1, fnId: 1, argStartSlot: 0, argCount: 1 },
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
    };
    const helper: FunctionIR = {
      id: 1,
      name: 'helper',
      strict: true,
      isAsync: false,
      isArrow: false,
      usesArguments: false,
      isMappedArguments: false,
      paramCount: 1,
      totalParams: 1,
      localCount: 2,
      capturedCells: [],
      blocks: [
        {
          id: 0,
          loopDepth: 0,
          isHotLoop: false,
          ops: [{ op: 'ADD_I32', dst: 1, a: 0, b: 0 }],
          terminator: { op: 'RET', valSlot: 1 },
        },
      ],
      exceptions: [],
    };
    const mod: ModuleIR = {
      sourceType: 'module',
      strict: true,
      constants: [{ kind: 'number', value: 5 }],
      functions: [caller, helper],
    };
    const plans = buildChaosPlans(SEED);
    const program = compileMeshModule(mod, {
      nodeCount: 2,
      classify: (block: BasicBlock) => (block.id === 0 ? 0 : 1),
      pi: true,
      chaos: true,
      chaosMaxHops: 1,
      chaosPlan: [4],
      chaosPlans: plans,
      boundaryEntanglement: true,
      integrity: false,
      seed: SEED,
    });
    // Caller's ADD_I32 was hijacked into engine 4 (only helper's ADD_I32 remains).
    expect(countOps(program, Op.ADD_I32)).toBe(1);
    expect(runVm(program, 0, [], { chaosPlans: plans })).toBe(15);
  });

  it('corrupts the hijacked business result when expectedMask does not match DagPlan m32 and guards out-of-bounds dst', () => {
    const entangled = compileEntangled();
    const hop = firstHop(entangled.program);
    const tailStart = spineStepEnd(hop.prog, 10);
    // Flip a bit in expectedMask (bytes tailStart + 2..5) without altering route ticket.
    const badMaskProg = new Uint8Array(hop.prog);
    badMaskProg[tailStart + 2] = badMaskProg[tailStart + 2]! ^ 1;
    const tamperedMask: VmProgram = {
      functions: entangled.program.functions.map((fn) => ({
        ...fn,
        chaos: fn.chaos!.map((edge) => ({
          hops: edge.hops.map((h) => ({ ...h, prog: badMaskProg })),
        })),
      })),
    };
    expect(runVm(tamperedMask, 0, [], { chaosPlans: entangled.plans })).toBe(12 ^ 1);

    // Tampered dst >= o.length must not expand an Array SlotFile.
    const badDstProg = new Uint8Array(hop.prog);
    badDstProg[tailStart + 7] = 0xff;
    badDstProg[tailStart + 8] = 0xff;
    const ran = runInvertibleDag([5, 7, 0, 0], 0, badDstProg, entangled.plans.get(4));
    expect(ran.slots.length).toBe(4);
    const emitted = emitStandaloneRuntime(entangled.program, {
      runtimeFnName: '__run',
      chaosPlans: entangled.plans,
    });
    expect(emitted).toContain('if (d >= o.length) continue;');
  });
});
