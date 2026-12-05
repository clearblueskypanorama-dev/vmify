import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { emitRegisterRuntime } from '../src/arch/register/emitter.js';
import {
  planDispatchSlices,
  selectDispatcherTopology,
} from '../src/arch/register/dispatcher.js';
import { syncFiberPlugin } from '../src/features/sync-fiber/index.js';
import { buildEngineMaps } from '../src/isa/maps.js';
import { remapProgramOpcodes } from '../src/isa/remap.js';
import { lowerProgram } from '../src/ir/lower.js';
import { runOracle } from '../src/ir/oracle.js';
import type { ModuleIR } from '../src/ir/types.js';
import { chooseEngineCount, estimateMeshShape } from '../src/mesh/engines.js';
import { obfuscate } from '../src/index.js';
import { compilePresetModule } from '../src/pipeline/compile.js';
import { runRegisterPipeline } from '../src/pipeline/register.js';
import type { PipelineRecipe } from '../src/pipeline/presets.js';
import { analyzeProgram } from '../src/runtime/analysis.js';

const SEED = 5;
const RECIPE: PipelineRecipe = {
  version: 'v2',
  nodeCount: 4,
  fuse: true,
  dynamicSuperops: true,
};

const TWO_LOOPS = `let a = 0; for (let i = 0; i < 4; i++) a = (a + i) | 0;
let b = 0; for (let j = 0; j < 4; j++) b = (b + j) | 0;
out = a + b;`;

function lower(code: string): ModuleIR {
  const parsed = parseSync('slices.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error(parsed.errors[0]?.message);
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function sandbox(): Record<string, unknown> {
  const box = Object.create(globalThis) as Record<string, unknown>;
  box.out = undefined;
  return box;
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

function emitSplit(
  code: string,
  options: { readonly fiberBudget?: number } = {},
): {
  readonly module: ModuleIR;
  readonly pipeline: ReturnType<typeof runRegisterPipeline>;
  readonly source: string;
} {
  const module = lower(code);
  const pipeline = runRegisterPipeline(module, RECIPE, {
    seed: SEED,
    nodeCount: 4,
    engines: true,
    slotPermutation: true,
    coldSuperops: true,
    thermalPartition: true,
  });
  const logical = pipeline.compilation.program;
  const maps = buildEngineMaps(SEED);
  const physical = remapProgramOpcodes(logical, maps);
  const fiberOptions =
    options.fiberBudget === undefined
      ? undefined
      : {
          seed: SEED,
          budget: options.fiberBudget,
          ratio: 0.35,
          reversibleDecoys: false,
        };
  const hooks =
    fiberOptions === undefined
      ? undefined
      : [
          syncFiberPlugin(fiberOptions).createRuntimeHooks!(fiberOptions, {
            nodes: [],
            superops: physical.superops ?? [],
            metadata: new Map(),
            program: physical,
          }),
        ];
  const source = emitRegisterRuntime(physical, {
    runtimeFnName: '__run',
    analysis: analyzeProgram(logical),
    maps,
    seed: SEED,
    nodeSlices: true,
    hotEngines: pipeline.hotEngines,
    ...(hooks === undefined ? {} : { hooks }),
  });
  return { module, pipeline, source };
}

async function oracleOut(module: ModuleIR): Promise<{ value: unknown; out: unknown }> {
  const box = sandbox();
  const value = await runOracle(module, 0, [], { globals: box });
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { value, out: box.out };
}

describe('engine dispatcher slices (V2-8b-3b)', () => {
  it('plans one slice per engine and ignores single-engine programs', () => {
    expect(planDispatchSlices([0, 1, 2, 3], true)).toEqual({
      engines: [0, 1, 2, 3],
      sliced: true,
    });
    expect(planDispatchSlices([3, 1, 1, 0], true)).toEqual({
      engines: [0, 1, 3],
      sliced: true,
    });
    expect(planDispatchSlices([0], true)).toEqual({ engines: [0], sliced: false });
    expect(planDispatchSlices([0, 1], false)).toEqual({ engines: [0, 1], sliced: false });
  });

  it('keeps hot engines on the flat switch', () => {
    const hot = new Set([2]);
    expect(selectDispatcherTopology(2, { polymorphic: true, hotEngines: hot, seed: 1 })).toBe(
      'flat-switch',
    );
    expect(selectDispatcherTopology(0, { polymorphic: true, hotEngines: hot, seed: 1 })).toBe(
      'flat-switch',
    );
    expect(selectDispatcherTopology(1, { polymorphic: false, seed: 1 })).toBe('flat-switch');
  });

  it('keeps execution identical across engine transitions and root returns', async () => {
    const { module, pipeline, source } = emitSplit(TWO_LOOPS);
    const hotEngines = new Set(
      pipeline.graph.functions[0]!.nodes
        .filter((node) => node.isHot)
        .map((node) => node.engineVariant),
    );
    expect(hotEngines.size).toBeGreaterThanOrEqual(2);
    expect(pipeline.hotEngines.length).toBeGreaterThan(0);
    const expected = await oracleOut(module);
    const box = sandbox();
    expect(await runtimeOf(source)(0, [], undefined, box)).toBe(expected.value);
    expect(box.out).toBe(expected.out);
  });

  it('forwards async awaits and hops across slices', async () => {
    const { module, source } = emitSplit(`
      async function f() {
        let s = 0;
        for (let i = 0; i < 3; i++) { s = (s + i) | 0; await 0; }
        return s;
      }
      out = await f();
    `);
    const expected = await oracleOut(module);
    const box = sandbox();
    expect(await runtimeOf(source)(0, [], undefined, box)).toBe(expected.value);
    expect(box.out).toBe(expected.out);
  });

  it('resolves try/catch boundaries and uncaught errors after a slice return', async () => {
    const caught = emitSplit(`
      let s = 0;
      try {
        for (let i = 0; i < 4; i++) {
          if (i === 2) throw new Error('x');
          s = (s + i) | 0;
        }
      } catch (e) { s = -1; }
      out = s;
    `);
    const expected = await oracleOut(caught.module);
    const box = sandbox();
    expect(await runtimeOf(caught.source)(0, [], undefined, box)).toBe(expected.value);
    expect(box.out).toBe(expected.out);

    const uncaught = emitSplit(`
      let s = 0;
      for (let i = 0; i < 3; i++) {
        if (i === 1) throw new Error('boom');
        s = (s + i) | 0;
      }
      out = s;
    `);
    expect(() => runtimeOf(uncaught.source)(0, [], undefined, sandbox())).toThrow('boom');
  });

  it('refills the fiber budget at slice boundaries', async () => {
    const { module, source } = emitSplit(TWO_LOOPS, { fiberBudget: 1 });
    const runtime = runtimeOf(source) as ((
      id: number,
      args: readonly unknown[],
      thisValue?: unknown,
      env?: Record<string, unknown>,
    ) => unknown) & { fiberStats?: () => { slices: number } };
    const expected = await oracleOut(module);
    const box = sandbox();
    const value = await runtime(0, [], undefined, box);
    expect(value).toBe(expected.value);
    expect(box.out).toBe(expected.out);
    expect(runtime.fiberStats?.().slices ?? 0).toBeGreaterThan(0);
  });

  it('sizes the engine pool from mesh density and hot components', () => {
    const shape = estimateMeshShape(lower(TWO_LOOPS), { nodeCount: 4, seed: SEED });
    expect(shape.nodes).toBeGreaterThanOrEqual(2);
    expect(shape.hotRegions).toBeGreaterThanOrEqual(1);
    expect(chooseEngineCount({ nodes: 1, hotRegions: 0 }, { maxEngines: 6, seed: 1 })).toBe(1);
    expect(chooseEngineCount({ nodes: 2, hotRegions: 2 }, { maxEngines: 6, seed: 1 })).toBe(2);
    const chosen = chooseEngineCount({ nodes: 12, hotRegions: 2 }, { maxEngines: 6, seed: 1 });
    expect(chosen).toBeGreaterThanOrEqual(2);
    expect(chosen).toBeLessThanOrEqual(6);
    expect(chooseEngineCount({ nodes: 12, hotRegions: 2 }, { maxEngines: 6, seed: 1 })).toBe(chosen);
    expect(chooseEngineCount({ nodes: 12, hotRegions: 2 }, { maxEngines: 16, seed: 2 })).toBeLessThanOrEqual(6);
    const counts = new Set(
      Array.from({ length: 16 }, (_, index) =>
        chooseEngineCount({ nodes: 20, hotRegions: 2 }, { maxEngines: 6, seed: index + 1 }),
      ),
    );
    expect(Math.max(...counts)).toBeGreaterThanOrEqual(5);
  });

  it('exposes the adaptive pool through preset compilation', () => {
    const module = lower(TWO_LOOPS);
    expect(compilePresetModule(module, { preset: 'fast', seed: SEED }).engineCount).toBe(1);
    expect(compilePresetModule(module, { preset: 'balanced', seed: SEED }).engineCount).toBe(4);
    const hardened = compilePresetModule(module, { preset: 'hardened', seed: SEED });
    expect(hardened.engineCount).toBeGreaterThanOrEqual(2);
    expect(hardened.engineCount).toBeLessThanOrEqual(6);
  });

  it('pins direct-call callee entries to the caller hot engine', () => {
    const module = lower(`
      function helper(x) { return (x + 1) | 0; }
      let s = 0;
      for (let i = 0; i < 8; i++) s = helper(s) | 0;
      out = s;
    `);
    const pipeline = runRegisterPipeline(module, RECIPE, {
      seed: SEED,
      nodeCount: 4,
      engines: true,
      thermalPartition: true,
      engineCount: 4,
    });
    const caller = pipeline.graph.functions[0]!;
    const hot = caller.nodes.find((node) => node.isHot)!;
    const call = hot.blocks
      .flatMap((block) => block.ops)
      .find((op) => op.op === 'CALL_DIRECT');
    expect(call).toBeDefined();
    const target = pipeline.graph.functions.find((fn) => fn.fnId === call!.fnId)!;
    expect(target.nodes[0]!.engineVariant).toBe(hot.engineVariant);
  });

  it('runs a six-engine hardened bundle', async () => {
    const BIG = `
      function f1(n) { let s = 0; for (let i = 0; i < n; i++) s = (s + i * 3) | 0; return s; }
      function f2(n) { let s = 1; for (let i = 0; i < n; i++) s = (s ^ (i + 7)) | 0; return s; }
      function f3(n) { let s = 2; for (let i = 0; i < n; i++) s = (s - i) | 0; return s; }
      function f4(n) { let s = 3; for (let i = 0; i < n; i++) s = (s + (i << 1)) | 0; return s; }
      function f5(n) { let s = 4; for (let i = 0; i < n; i++) s = (s + (i | 1)) | 0; return s; }
      function f6(n) { let s = 5; for (let i = 0; i < n; i++) s = (s - (i << 2)) | 0; return s; }
      function f7(n) { let s = 6; for (let i = 0; i < n; i++) s = (s ^ (i * 5)) | 0; return s; }
      function f8(n) { let s = 7; for (let i = 0; i < n; i++) s = (s + i) | 0; return s; }
      globalThis.__slices_big_out =
        f1(8) + f2(8) + f3(8) + f4(8) + f5(8) + f6(8) + f7(8) + f8(8);
    `;
    expect(compilePresetModule(lower(BIG), { preset: 'hardened', seed: 1 }).engineCount).toBe(6);
    (globalThis as Record<string, unknown>).__slices_big_out = undefined;
    new Function(BIG)();
    const expected = (globalThis as Record<string, unknown>).__slices_big_out;
    (globalThis as Record<string, unknown>).__slices_big_out = undefined;
    new Function(obfuscate(BIG, {
      preset: 'hardened',
      mode: 'full',
      packaging: 'packed',
      seed: 1,
    }).code)();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((globalThis as Record<string, unknown>).__slices_big_out).toBe(expected);
  });
});
