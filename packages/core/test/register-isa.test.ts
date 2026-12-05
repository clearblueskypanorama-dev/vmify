import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { emitRegisterRuntime } from '../src/arch/register/emitter.js';
import { validateRegisterProgram } from '../src/arch/register/validator.js';
import { keyBlindingPlugin } from '../src/features/key-blinding/index.js';
import { analyzeProgram } from '../src/runtime/analysis.js';
import { buildEngineMaps } from '../src/isa/maps.js';
import { remapProgramOpcodes } from '../src/isa/remap.js';
import { lowerProgram } from '../src/ir/lower.js';
import { runOracle } from '../src/ir/oracle.js';
import type { ModuleIR } from '../src/ir/types.js';
import { packProgram } from '../src/pack/index.js';
import type { BundleArtifact } from '../src/pipeline/types.js';
import { dynamicSuperopsPlugin, runRegisterPipeline } from '../src/pipeline/register.js';
import type { PipelineRecipe } from '../src/pipeline/presets.js';

const SEED = 13;
const RECIPE: PipelineRecipe = {
  version: 'v2',
  nodeCount: 1,
  fuse: true,
  dynamicSuperops: false,
};

interface Fixture {
  readonly name: string;
  readonly code: string;
}

const CORPUS: readonly Fixture[] = [
  {
    name: 'loop',
    code: 'let s = 0; for (let i = 0; i < 8; i++) s = (s + i) | 0; out = s;',
  },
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
  const parsed = parseSync('isa.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error(parsed.errors[0]?.message);
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function compile(code: string, nodeCount = 3) {
  const module = lower(code);
  const pipeline = runRegisterPipeline(module, RECIPE, {
    seed: SEED,
    nodeCount,
    slotPermutation: true,
    engines: true,
    plugins: [dynamicSuperopsPlugin()],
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

describe('register ISA permutation and packed codec (V2-4c)', () => {
  for (const fixture of CORPUS) {
    it(`matches the IR oracle for ${fixture.name}`, async () => {
      const { module, physical, analysis, maps } = compile(fixture.code);
      expect(physical.functions.every((fn) => fn.physical === true)).toBe(true);
      const engineIds = new Set(
        physical.functions.flatMap((fn) =>
          (fn.nodes ?? []).map((node) => node.engine ?? fn.engine ?? 0),
        ),
      );
      expect(engineIds.size).toBeGreaterThan(1);

      const oracleBox = sandbox();
      const oracleValue = await runOracle(module, 0, [], { globals: oracleBox });
      await flush();

      const source = emitRegisterRuntime(physical, {
        runtimeFnName: '__run',
        analysis,
        maps,
        seed: SEED,
      });
      const parsed = parseSync('isa-out.mjs', source, { sourceType: 'module' });
      expect(parsed.errors).toEqual([]);
      const emitBox = sandbox();
      const emitted = await runtimeOf(source)(0, [], undefined, emitBox);
      await flush();

      expect(emitted).toBe(oracleValue);
      expect(emitBox.out).toBe(oracleBox.out);
    });
  }

  it('applies ISA permutation to logical opcode words', () => {
    const { logical, physical } = compile(CORPUS[0]!.code);
    const logicalWords = [...(logical.functions[0]!.nodes ?? [])].map((node) =>
      Array.from(node.code).join(','),
    );
    const physicalWords = [...(physical.functions[0]!.nodes ?? [])].map((node) =>
      Array.from(node.code).join(','),
    );
    expect(physicalWords).not.toEqual(logicalWords);
  });

  it('runs a single-node engine program', async () => {
    const { module, physical, analysis, maps } = compile(CORPUS[0]!.code, 1);
    expect(physical.functions[0]?.nodes?.length).toBe(1);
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

  it('decodes literal key-blinded strings without exposing plaintext', async () => {
    const { module, physical, analysis, maps } = compile(CORPUS[2]!.code);
    const options = {
      mode: 'wtf8' as const,
      seed: SEED,
      perCall: false,
      recordConst: false,
      zeroIntrinsicCore: false,
    };
    const artifact: BundleArtifact = {
      nodes: [],
      superops: physical.superops ?? [],
      metadata: new Map(),
      program: physical,
    };
    const keyBlinding = keyBlindingPlugin(options).createRuntimeHooks!(options, artifact);
    const source = emitRegisterRuntime(physical, {
      runtimeFnName: '__run',
      analysis,
      maps,
      seed: SEED,
      stringBlinding: 'wtf8',
      hooks: [keyBlinding],
    });
    expect(source).not.toContain('vmify-secret-');

    const oracleBox = sandbox();
    const oracleValue = await runOracle(module, 0, [], { globals: oracleBox });
    await flush();
    const emitBox = sandbox();
    expect(await runtimeOf(source)(0, [], undefined, emitBox)).toBe(oracleValue);
    expect(emitBox.out).toBe(oracleBox.out);
  });

  for (const fixture of CORPUS) {
    it(`runs a packed physical program through the v2 decoder for ${fixture.name}`, async () => {
      const { module, physical, analysis, maps } = compile(fixture.code);
      const packed = packProgram(physical, { seed: SEED, stringBlinding: 'wtf8' });
      const source = emitRegisterRuntime(physical, {
        runtimeFnName: '__run',
        analysis,
        maps,
        seed: SEED,
        packed,
        stringBlinding: 'wtf8',
      });
      if (fixture.code.includes('vmify-secret-')) {
        expect(source).not.toContain('vmify-secret-');
      }

      const oracleBox = sandbox();
      const oracleValue = await runOracle(module, 0, [], { globals: oracleBox });
      await flush();
      const emitBox = sandbox();
      expect(await runtimeOf(source)(0, [], undefined, emitBox)).toBe(oracleValue);
      expect(emitBox.out).toBe(oracleBox.out);
    });
  }

  it('is deterministic per seed and changes across seeds', () => {
    const first = compile(CORPUS[0]!.code);
    const second = compile(CORPUS[0]!.code);
    const emit = (run: ReturnType<typeof compile>, seed: number): string =>
      emitRegisterRuntime(run.physical, {
        runtimeFnName: '__run',
        analysis: run.analysis,
        maps: run.maps,
        seed,
      });
    const a = emit(first, SEED);
    const b = emit(second, SEED);
    expect(b).toBe(a);

    const otherSeed = SEED + 1;
    const other = runRegisterPipeline(lower(CORPUS[0]!.code), RECIPE, {
      seed: otherSeed,
      nodeCount: 3,
      slotPermutation: true,
      engines: true,
      plugins: [dynamicSuperopsPlugin()],
    });
    const otherLogical = other.compilation.program;
    const otherMaps = buildEngineMaps(otherSeed);
    const otherPhysical = remapProgramOpcodes(otherLogical, otherMaps);
    const changed = emitRegisterRuntime(otherPhysical, {
      runtimeFnName: '__run',
      analysis: analyzeProgram(otherLogical),
      maps: otherMaps,
      seed: otherSeed,
    });
    expect(changed).not.toBe(a);
  });
});
