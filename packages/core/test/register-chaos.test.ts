import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { emitRegisterRuntime } from '../src/arch/register/emitter.js';
import { validateRegisterProgram } from '../src/arch/register/validator.js';
import { analyzeProgram } from '../src/runtime/analysis.js';
import { buildEngineMaps } from '../src/isa/maps.js';
import { remapProgramOpcodes } from '../src/isa/remap.js';
import { lowerProgram } from '../src/ir/lower.js';
import { runOracle } from '../src/ir/oracle.js';
import type { ModuleIR } from '../src/ir/types.js';
import { chaosCanopyPlugin } from '../src/features/chaos-canopy/index.js';
import { dynamicSuperopsPlugin, runRegisterPipeline } from '../src/pipeline/register.js';
import type { PipelineRecipe } from '../src/pipeline/presets.js';
import type { ChaosEngineId } from '../src/runtime/types.js';

const SEED = 17;
const ENGINES: readonly ChaosEngineId[] = [0, 1, 3];
const RECIPE: PipelineRecipe = {
  version: 'v2',
  nodeCount: 1,
  fuse: true,
  dynamicSuperops: false,
};

const LOOP = 'let s = 0; for (let i = 0; i < 8; i++) s = (s + i) | 0; out = s;';

interface Fixture {
  readonly name: string;
  readonly code: string;
}

const CORPUS: readonly Fixture[] = [
  { name: 'loop', code: LOOP },
  {
    name: 'closure and class',
    code: `function counter() { let n = 0; return () => ++n; }
class Box { constructor(v) { this.v = v; } read() { return this.v; } }
const c = counter();
for (let i = 0; i < 3; i++) c();
out = c() + new Box(7).read();`,
  },
  {
    name: 'string and try catch',
    code: `let x = 'vmify-secret-';
try {
  for (let i = 0; i < 4; i++) { x += String(i); if (i === 2) throw new RangeError('boom'); }
} catch (e) { x += e.message; }
out = x;`,
  },
];

function lower(code: string): ModuleIR {
  const parsed = parseSync('chaos.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error(parsed.errors[0]?.message);
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function compile(code: string, forcedEngines?: readonly ChaosEngineId[]) {
  const module = lower(code);
  const pipeline = runRegisterPipeline(module, RECIPE, {
    seed: SEED,
    nodeCount: 3,
    slotPermutation: true,
    engines: true,
    plugins: [
      dynamicSuperopsPlugin(),
      chaosCanopyPlugin({
        seed: SEED,
        maxHops: 1,
        engines: ENGINES,
        budgetBytes: 4096,
        ...(forcedEngines === undefined ? {} : { forcedEngines }),
      }),
    ],
  });
  const logical = pipeline.compilation.program;
  expect(validateRegisterProgram(logical)).toEqual([]);
  const analysis = analyzeProgram(logical);
  const maps = buildEngineMaps(SEED);
  const physical = remapProgramOpcodes(logical, maps);
  return { module, logical, physical, analysis, maps };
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

describe('register chaos canopy (V2-4d-1)', () => {
  it('lands chaos edges on the loop fixture', () => {
    const { logical } = compile(LOOP);
    const fn = logical.functions[0]!;
    expect(fn.chaos?.length ?? 0).toBeGreaterThan(0);
    const hops = fn.chaos!.flatMap((edge) => edge.hops);
    expect(hops.length).toBeGreaterThan(0);
    expect(hops.every((hop) => ENGINES.includes(hop.engine))).toBe(true);
    expect(fn.nodes!.slice(1).every((node) => node.permutation === undefined)).toBe(true);
  });

  for (const fixture of CORPUS) {
    it(`matches the oracle with chaos for ${fixture.name}`, async () => {
      const { module, logical, physical, analysis, maps } = compile(fixture.code);
      if ((logical.functions[0]?.chaos?.length ?? 0) === 0) return;

      const oracleBox = sandbox();
      const oracleValue = await runOracle(module, 0, [], { globals: oracleBox });
      await flush();

      const source = emitRegisterRuntime(physical, {
        runtimeFnName: '__run',
        analysis,
        maps,
        seed: SEED,
      });
      const parsed = parseSync('chaos-out.mjs', source, { sourceType: 'module' });
      expect(parsed.errors).toEqual([]);
      const emitBox = sandbox();
      const emitted = await runtimeOf(source)(0, [], undefined, emitBox);
      await flush();

      expect(emitted).toBe(oracleValue);
      expect(emitBox.out).toBe(oracleBox.out);
    });
  }

  for (const engine of ENGINES) {
    it(`matches the oracle with forced chaos engine ${String(engine)}`, async () => {
      const { module, logical, physical, analysis, maps } = compile(LOOP, [engine]);
      const fn = logical.functions[0]!;
      expect(fn.chaos?.length ?? 0).toBeGreaterThan(0);
      expect(
        fn.chaos!.flatMap((edge) => edge.hops).every((hop) => hop.engine === engine),
      ).toBe(true);

      const oracleBox = sandbox();
      const oracleValue = await runOracle(module, 0, [], { globals: oracleBox });
      await flush();
      const source = emitRegisterRuntime(physical, {
        runtimeFnName: '__run',
        analysis,
        maps,
        seed: SEED,
      });
      const emitBox = sandbox();
      expect(await runtimeOf(source)(0, [], undefined, emitBox)).toBe(oracleValue);
      expect(emitBox.out).toBe(oracleBox.out);
    });
  }
});
