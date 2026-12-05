import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { emitRegisterRuntime } from '../src/arch/register/emitter.js';
import { partitionModule } from '../src/graph/partition.js';
import { buildEngineMaps } from '../src/isa/maps.js';
import { remapProgramOpcodes } from '../src/isa/remap.js';
import { lowerProgram } from '../src/ir/lower.js';
import { runOracle } from '../src/ir/oracle.js';
import type { ModuleIR } from '../src/ir/types.js';
import {
  MAX_HOT_EXTRA_OPCODES,
  MAX_HOT_SPILLOVER_BLOCKS,
  planMeshFunction,
} from '../src/mesh/partition.js';
import { analyzeProgram } from '../src/runtime/analysis.js';
import { runRegisterPipeline } from '../src/pipeline/register.js';
import type { PipelineRecipe } from '../src/pipeline/presets.js';

const SEED = 5;
const RECIPE: PipelineRecipe = {
  version: 'v2',
  nodeCount: 4,
  fuse: true,
  dynamicSuperops: true,
};

const SINGLE_LOOP = 'let s = 0; for (let i = 0; i < 8; i++) s = (s + i) | 0; out = s;';
const TWO_LOOPS = `let a = 0; for (let i = 0; i < 4; i++) a = (a + i) | 0;
let b = 0; for (let j = 0; j < 4; j++) b = (b + j) | 0;
out = a + b;`;
const NESTED = `let s = 0;
for (let i = 0; i < 4; i++) { for (let j = 0; j < 4; j++) s = (s + i * j) | 0; }
out = s;`;
const TRY_TAIL = `let s = 0;
for (let i = 0; i < 4; i++) s = (s + i) | 0;
try { s = (s + 1) | 0; } catch (e) { s = -1; }
out = s;`;
const ASYNC_LOOP = `async function f() {
  let s = 0;
  for (let i = 0; i < 3; i++) { s = (s + i) | 0; await 0; }
  return s;
}
out = await f();`;

function lower(code: string): ModuleIR {
  const parsed = parseSync('thermal.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error(parsed.errors[0]?.message);
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function planFor(code: string, nodeCount = 4, seed = SEED) {
  const fn = lower(code).functions[0]!;
  return { fn, plan: planMeshFunction(fn, { thermal: true, nodeCount, seed }) };
}

function hotNodesOf(
  fn: ReturnType<typeof lower>['functions'][number],
  plan: ReturnType<typeof planMeshFunction>,
): number[] {
  return [...new Set(fn.blocks.filter((block) => block.isHotLoop === true).map(
    (block) => plan.assignments.get(block.id)!,
  ))].sort((left, right) => left - right);
}

function opsOf(
  fn: ReturnType<typeof lower>['functions'][number],
  blocks: readonly number[],
): Set<string> {
  const names = new Set<string>();
  for (const id of blocks) {
    const block = fn.blocks.find((entry) => entry.id === id);
    if (block === undefined) continue;
    for (const op of block.ops) names.add(op.op);
    names.add(block.terminator.op);
  }
  return names;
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

describe('thermal mixed partition (V2-8b-3a)', () => {
  it('dedicates one node per hot component with distinct engines', () => {
    const { fn, plan } = planFor(TWO_LOOPS);
    expect(plan.fallback).toBe(false);
    const hotNodes = hotNodesOf(fn, plan);
    expect(hotNodes).toHaveLength(2);
    const engines = hotNodes.map((node) => plan.nodeEngines![node]!);
    expect(new Set(engines).size).toBe(2);
    expect(plan.nodeCount).toBeGreaterThanOrEqual(3);
  });

  it('merges overflow hot components into one node instead of falling back', () => {
    const { fn, plan } = planFor(TWO_LOOPS, 2);
    expect(plan.fallback).toBe(false);
    expect(hotNodesOf(fn, plan)).toHaveLength(1);
    expect(plan.nodeCount).toBeLessThanOrEqual(2);
  });

  it('spills only capped cold leaf blocks onto the hot node', () => {
    const { fn, plan } = planFor(SINGLE_LOOP);
    const [hotNode] = hotNodesOf(fn, plan);
    expect(hotNode).toBeDefined();
    const hot = fn.blocks.filter((block) => block.isHotLoop === true).map((block) => block.id);
    const cold = fn.blocks
      .filter((block) => !block.isHotLoop && plan.assignments.get(block.id) === hotNode)
      .map((block) => block.id);
    expect(cold.length).toBeGreaterThan(0);
    expect(cold.length).toBeLessThanOrEqual(MAX_HOT_SPILLOVER_BLOCKS);
    const hotOps = opsOf(fn, hot);
    const extra = [...opsOf(fn, cold)].filter((name) => !hotOps.has(name));
    expect(extra.length).toBeLessThanOrEqual(MAX_HOT_EXTRA_OPCODES);
  });

  it('keeps try/catch regions out of hot spillover', () => {
    const { fn, plan } = planFor(TRY_TAIL);
    const [hotNode] = hotNodesOf(fn, plan);
    const spilled = fn.blocks.filter(
      (block) => !block.isHotLoop && plan.assignments.get(block.id) === hotNode,
    );
    for (const block of spilled) {
      const inTry = fn.exceptions.some(
        (entry) => block.id >= entry.tryStartBlock && block.id <= entry.tryEndBlock,
      );
      expect(inTry).toBe(false);
    }
  });

  it('is deterministic per seed', () => {
    const first = planFor(NESTED);
    const second = planFor(NESTED);
    expect(second.plan.assignments).toEqual(first.plan.assignments);
    expect(second.plan.nodeEngines).toEqual(first.plan.nodeEngines);
  });

  it('wires thermal engines through the graph partitioner', () => {
    const graph = partitionModule(lower(TWO_LOOPS), {
      seed: SEED,
      nodeCount: 4,
      thermalPartition: true,
    });
    const fn = graph.functions[0]!;
    const hot = fn.nodes.filter((node) => node.isHot);
    expect(hot.length).toBeGreaterThanOrEqual(2);
    expect(new Set(hot.map((node) => node.engineVariant)).size).toBe(hot.length);
    for (const node of fn.nodes) {
      expect(node.engineVariant).toBeGreaterThanOrEqual(0);
      expect(node.engineVariant).toBeLessThanOrEqual(3);
    }
  });

  for (const [name, code] of [
    ['single loop', SINGLE_LOOP],
    ['two loops', TWO_LOOPS],
    ['nested loops', NESTED],
    ['try tail', TRY_TAIL],
  ] as const) {
    it(`keeps execution identical: ${name}`, async () => {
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
      const maps = buildEngineMaps(SEED, { operandPermutation: true, mergedHandlers: true });
      const physical = remapProgramOpcodes(logical, maps);
      const source = emitRegisterRuntime(physical, {
        runtimeFnName: '__run',
        analysis: analyzeProgram(logical),
        maps,
        seed: SEED,
        mergedHandlers: true,
      });
      const oracleBox = sandbox();
      const oracleValue = await runOracle(module, 0, [], { globals: oracleBox });
      await flush();
      const emitBox = sandbox();
      expect(await runtimeOf(source)(0, [], undefined, emitBox)).toBe(oracleValue);
      expect(emitBox.out).toBe(oracleBox.out);
    });
  }

  it('keeps an async loop correct', async () => {
    const module = lower(ASYNC_LOOP);
    const pipeline = runRegisterPipeline(module, RECIPE, {
      seed: SEED,
      nodeCount: 4,
      engines: true,
      slotPermutation: true,
      thermalPartition: true,
    });
    const logical = pipeline.compilation.program;
    const maps = buildEngineMaps(SEED);
    const physical = remapProgramOpcodes(logical, maps);
    const source = emitRegisterRuntime(physical, {
      runtimeFnName: '__run',
      analysis: analyzeProgram(logical),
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
});
