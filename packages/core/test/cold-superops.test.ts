import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { emitRegisterRuntime } from '../src/arch/register/emitter.js';
import {
  buildRegisterPeepholePlan,
  type PeepholeScope,
} from '../src/arch/register/peephole.js';
import { validateRegisterProgram } from '../src/arch/register/validator.js';
import { buildEngineMaps } from '../src/isa/maps.js';
import { remapProgramOpcodes } from '../src/isa/remap.js';
import { lowerProgram } from '../src/ir/lower.js';
import { runOracle } from '../src/ir/oracle.js';
import type { IrOp, IrTerminator, ModuleIR } from '../src/ir/types.js';
import { packProgram } from '../src/pack/index.js';
import { analyzeProgram } from '../src/runtime/analysis.js';
import { runRegisterPipeline } from '../src/pipeline/register.js';
import type { PipelineRecipe } from '../src/pipeline/presets.js';

const SEED = 7;
const RECIPE: PipelineRecipe = {
  version: 'v2',
  nodeCount: 3,
  fuse: true,
  dynamicSuperops: true,
};

const CORPUS = [
  'out = JSON.parse;',
  'out = globalThis.Math.PI;',
  'const o = { a: 41 }; out = o.a + 1;',
  'let x = 7; out = (x + 5) | 0;',
] as const;

function lower(code: string): ModuleIR {
  const parsed = parseSync('cold.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error(parsed.errors[0]?.message);
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function compile(code: string, nodeCount = 3, coldSuperops = true) {
  const module = lower(code);
  const pipeline = runRegisterPipeline(module, RECIPE, {
    seed: SEED,
    nodeCount,
    engines: true,
    slotPermutation: true,
    coldSuperops,
  });
  const logical = pipeline.compilation.program;
  expect(validateRegisterProgram(logical)).toEqual([]);
  return { module, logical, analysis: analyzeProgram(logical) };
}

function sandbox(): Record<string, unknown> {
  const box = Object.create(globalThis) as Record<string, unknown>;
  box.out = undefined;
  return box;
}

function flush(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function runtimeOf(source: string): (
  id: number,
  args: readonly unknown[],
  thisValue?: unknown,
  env?: Record<string, unknown>,
) => unknown {
  return new Function(`${source}\nreturn __run;`)() as (
    id: number,
    args: readonly unknown[],
    thisValue?: unknown,
    env?: Record<string, unknown>,
  ) => unknown;
}

function templatesOf(program: ReturnType<typeof compile>['logical']): string[] {
  return (program.superops ?? [])
    .filter((spec) => spec.template !== undefined)
    .map((spec) => `${String(spec.id)}:${spec.template ?? ''}`);
}

function callOps(dst: number, src: number): IrOp[] {
  return [
    { op: 'CONST', dst: 1, constIdx: 0 },
    { op: 'GET_PROP', dst, obj: src, key: 1 },
  ];
}

function scopeOf(
  ops: readonly IrOp[],
  reads: ReadonlyMap<number, number>,
  isHotLoop = false,
): PeepholeScope {
  const terminator: IrTerminator = { op: 'JMP', targetBlock: 1 };
  return {
    scopeId: 'scope',
    blocks: [{ id: 0, ops, terminator, ...(isHotLoop ? { isHotLoop: true } : {}) }],
    reads,
    constNumber: () => undefined,
  };
}

describe('cold semantic superops (V2-8b-2)', () => {
  it('matches a single-use CONST before GET_PROP', () => {
    const plan = buildRegisterPeepholePlan(
      [scopeOf(callOps(2, 0), new Map([[0, 1], [1, 1]]))],
      { fuse: false, coldSuperops: true },
    );
    const spans = plan.spans.get('scope')!.get(0)!;
    expect(spans).toHaveLength(1);
    expect(spans[0]!.fusion).toMatchObject({
      kind: 'cold',
      template: 'get-prop-const',
      id: 137,
      dst: 2,
      src: 0,
      keyConstIdx: 0,
    });
    expect(plan.superops.map((spec) => spec.id)).toEqual([137]);
  });

  it('rejects shared constants, non-adjacent constants, and hot blocks', () => {
    const plan = (ops: readonly IrOp[], reads: ReadonlyMap<number, number>, hot = false) =>
      buildRegisterPeepholePlan([scopeOf(ops, reads, hot)], {
        fuse: false,
        coldSuperops: true,
      });
    expect(
      plan(callOps(2, 0), new Map([[0, 1], [1, 2]])).spans.get('scope')?.get(0) ?? [],
    ).toEqual([]);
    expect(
      plan(
        [
          { op: 'CONST', dst: 1, constIdx: 0 },
          { op: 'MOV', dst: 9, src: 0 },
          ...callOps(2, 0).slice(1),
        ],
        new Map([[0, 1], [1, 1]]),
      ).spans.get('scope')?.get(0) ?? [],
    ).toEqual([]);
    expect(
      plan(callOps(2, 0), new Map([[0, 1], [1, 1]]), true).spans.get('scope')?.get(0) ?? [],
    ).toEqual([]);
  });

  it('does nothing when the feature is off', () => {
    const plan = buildRegisterPeepholePlan(
      [scopeOf(callOps(2, 0), new Map([[0, 1], [1, 1]]))],
      { fuse: false, coldSuperops: false },
    );
    expect(plan.spans.get('scope')?.get(0) ?? []).toEqual([]);
    expect(plan.superops).toEqual([]);
  });

  it('allocates the fixed template ids for a single node', () => {
    expect(templatesOf(compile('out = JSON.parse;', 1).logical)).toEqual([
      '136:load-global-prop',
    ]);
    expect(templatesOf(compile('const o = { a: 41 }; out = o.a + 1;', 1).logical)).toEqual([
      '137:get-prop-const',
    ]);
    expect(templatesOf(compile('let x = 7; out = (x + 5) | 0;', 1).logical)).toEqual([
      '138:const-add-i32',
    ]);
  });

  it('leaves the program cold-free when the feature is off', () => {
    const { logical } = compile('out = globalThis.Math.PI;', 1, false);
    expect(templatesOf(logical)).toEqual([]);
    expect((logical.superops ?? []).every((spec) => spec.id < 136)).toBe(true);
  });

  for (const code of CORPUS) {
    it(`matches the oracle: ${code}`, async () => {
      const { module, logical, analysis } = compile(code);
      const maps = buildEngineMaps(SEED);
      const physical = remapProgramOpcodes(logical, maps);
      const source = emitRegisterRuntime(physical, {
        runtimeFnName: '__run',
        analysis,
        maps,
        seed: SEED,
      });
      const oracleBox = sandbox();
      const oracleValue = await runOracle(module, 0, [], { globals: oracleBox });
      await flush();
      const emitBox = sandbox();
      expect(await runtimeOf(source)(0, [], undefined, emitBox)).toBe(oracleValue);
      expect(emitBox.out).toBe(oracleBox.out);
    });
  }

  it('runs packed cold superops with the shared arm table', async () => {
    const code = 'out = globalThis.Math.PI + (JSON.parse ? 1 : 0);';
    const { module, logical, analysis } = compile(code);
    const maps = buildEngineMaps(SEED, { operandPermutation: true, mergedHandlers: true });
    const physical = remapProgramOpcodes(logical, maps);
    const packed = packProgram(physical, { seed: SEED, stringBlinding: 'wtf8' });
    const source = emitRegisterRuntime(physical, {
      runtimeFnName: '__run',
      analysis,
      maps,
      seed: SEED,
      packed,
      stringBlinding: 'wtf8',
      mergedHandlers: true,
    });
    const oracleBox = sandbox();
    const oracleValue = await runOracle(module, 0, [], { globals: oracleBox });
    await flush();
    const emitBox = sandbox();
    expect(await runtimeOf(source)(0, [], undefined, emitBox)).toBe(oracleValue);
    expect(emitBox.out).toBe(oracleBox.out);
  });
});
