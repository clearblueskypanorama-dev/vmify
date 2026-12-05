import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { emitRegisterRuntime } from '../src/arch/register/emitter.js';
import { analyzeProgram } from '../src/runtime/analysis.js';
import { buildEngineMaps } from '../src/isa/maps.js';
import { remapProgramOpcodes } from '../src/isa/remap.js';
import { lowerProgram } from '../src/ir/lower.js';
import { Op } from '../src/isa/spec.js';
import type { ModuleIR } from '../src/ir/types.js';
import { packProgram } from '../src/pack/index.js';
import { chaosCanopyPlugin } from '../src/features/chaos-canopy/index.js';
import { integritySealPlugin } from '../src/features/integrity-seal/index.js';
import { nodePoolPlugin } from '../src/features/node-pool/index.js';
import { dynamicSuperopsPlugin, runRegisterPipeline } from '../src/pipeline/register.js';
import type { PipelineRecipe } from '../src/pipeline/presets.js';
import type { BundleArtifact, RuntimeHooks } from '../src/pipeline/types.js';
import { computeDigestChain } from '../src/runtime/integrity.js';
import { DEFAULT_MAX_RESIDENT_NODES, sealProgramNodes } from '../src/runtime/pool.js';
import { runOracle } from '../src/ir/oracle.js';
import type { ChaosEngineId, VmProgram } from '../src/runtime/types.js';

const SEED = 19;
const ENGINES: readonly ChaosEngineId[] = [0, 1, 3];
const RECIPE: PipelineRecipe = {
  version: 'v2',
  nodeCount: 1,
  fuse: true,
  dynamicSuperops: false,
};

const SYNC_SOURCE = `
  const row = { x: 3 };
  let s = 0;
  for (let i = 0; i < 8; i++) s = (s + row.x + i) | 0;
  out = s;
`;

const THROW_SOURCE = `
  function explode(n) {
    if (n === 0) throw new Error("boom");
    return explode(n - 1) + 1;
  }
  try { explode(3); } catch (e) { out = "caught"; }
`;

function lower(code: string): ModuleIR {
  const parsed = parseSync('hardening.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error(parsed.errors[0]?.message);
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function compile(code: string) {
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
      }),
    ],
  });
  const logical = pipeline.compilation.program;
  const analysis = analyzeProgram(logical);
  const maps = buildEngineMaps(SEED);
  const physical = remapProgramOpcodes(logical, maps);
  const sealed = sealProgramNodes(physical);
  return { module, physical, sealed, analysis, maps };
}

function withIntegrity(program: VmProgram): VmProgram {
  return {
    ...program,
    functions: program.functions.map((fn) => {
      if (fn.nodes === undefined || fn.nodes.length === 0) return fn;
      const digests = computeDigestChain(fn.nodes, fn.chaos);
      const nodes = fn.nodes.map((node, index) => ({ ...node, digest: digests[index]! }));
      return { ...fn, nodes, code: nodes[0]!.code };
    }),
  };
}

function integrityHooks(
  program: VmProgram,
  tamper: 'passive' | 'degrade' | 'trap' = 'passive',
  rolling = false,
): RuntimeHooks {
  const options = { tamper, seal: true, rolling };
  const artifact: BundleArtifact = {
    nodes: [],
    superops: program.superops ?? [],
    metadata: new Map(),
    program,
  };
  return integritySealPlugin(options).createRuntimeHooks!(options, artifact);
}

function nodePoolHooks(
  program: VmProgram,
  tamper: 'passive' | 'degrade' | 'trap' = 'passive',
  rolling = false,
): RuntimeHooks {
  const options = {
    seal: true,
    tamper,
    rolling,
    maxResidentNodes: DEFAULT_MAX_RESIDENT_NODES,
  };
  const artifact: BundleArtifact = {
    nodes: [],
    superops: program.superops ?? [],
    metadata: new Map(),
    program,
  };
  return nodePoolPlugin(options).createRuntimeHooks!(options, artifact);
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

function emit(
  sealed: VmProgram,
  analysis: ReturnType<typeof analyzeProgram>,
  maps: ReturnType<typeof buildEngineMaps>,
  extra: Record<string, unknown> = {},
): string {
  const tamper = (extra.tamper as 'passive' | 'degrade' | 'trap' | undefined) ?? 'passive';
  return emitRegisterRuntime(sealed, {
    runtimeFnName: '__run',
    analysis,
    maps,
    seed: SEED,
    maxResidentNodes: DEFAULT_MAX_RESIDENT_NODES,
    hooks: [integrityHooks(sealed, tamper), nodePoolHooks(sealed, tamper)],
    ...extra,
  });
}

describe('register integrity, seal and node pool (V2-4d-2)', () => {
  for (const [name, source] of [
    ['sync loop', SYNC_SOURCE],
    ['exception unwind', THROW_SOURCE],
  ] as const) {
    it(`matches the oracle for sealed literal and packed ${name}`, async () => {
      const { module, sealed, analysis, maps } = compile(source);
      const oracleBox = sandbox();
      const oracleValue = await runOracle(module, 0, [], { globals: oracleBox });
      await flush();

      const literalSocket = sandbox();
      const literal = runtimeOf(emit(sealed, analysis, maps));
      expect(await literal(0, [], undefined, literalSocket)).toBe(oracleValue);
      expect(literalSocket.out).toBe(oracleBox.out);

      const packedProgram = packProgram(sealed, { seed: SEED, stringBlinding: 'wtf8' });
      const packedSocket = sandbox();
      const packed = runtimeOf(
        emit(sealed, analysis, maps, { packed: packedProgram, stringBlinding: 'wtf8' }),
      );
      expect(await packed(0, [], undefined, packedSocket)).toBe(oracleValue);
      expect(packedSocket.out).toBe(oracleBox.out);
    });
  }

  it('keeps sealed node pins balanced across repeated calls', async () => {
    const { sealed, analysis, maps } = compile(SYNC_SOURCE);
    const source = emit(sealed, analysis, maps);
    for (let i = 0; i < 5; i++) {
      const box = sandbox();
      const value = await runtimeOf(source)(0, [], undefined, box);
      expect(value).toBeUndefined();
      expect(box.out).toBe(52);
    }
  });

  it('transfers a cross-node catch through the sealed pool', async () => {
    const thrown = 'cross-node';
    const entryCode = new Uint16Array([Op.CONST, 0, 0, Op.THROW, 0]);
    const catchCode = new Uint16Array([Op.RET, 0]);
    const program: VmProgram = {
      functions: [
        {
          code: entryCode,
          consts: [thrown],
          slotCount: 1,
          paramCount: 0,
          capturedSlots: [],
          nodes: [
            {
              nodeId: 0,
              code: entryCode,
              consts: [thrown],
              blocks: [{ id: 0, offset: 0 }],
              handlers: [
                { tryStart: 0, tryEnd: 0, catchOffset: 0, catchSlot: 0, catchNode: 1 },
              ],
            },
            {
              nodeId: 1,
              code: catchCode,
              consts: [],
              blocks: [{ id: 0, offset: 0 }],
              handlers: [],
            },
          ],
        },
      ],
    };
    const sealed = sealProgramNodes(program);
    const source = emitRegisterRuntime(sealed, {
      runtimeFnName: '__run',
      analysis: analyzeProgram(program),
      maxResidentNodes: DEFAULT_MAX_RESIDENT_NODES,
      hooks: [integrityHooks(sealed), nodePoolHooks(sealed)],
    });
    expect(await runtimeOf(source)(0, [])).toBe(thrown);
  });

  it('applies passive and degrade tamper policies', async () => {
    const { physical, analysis, maps } = compile(SYNC_SOURCE);
    const signed = withIntegrity(physical);
    const tampered: VmProgram = {
      ...signed,
      functions: signed.functions.map((fn) => {
        if (fn.nodes === undefined) return fn;
        const nodes = fn.nodes.map((node, index) =>
          index === 0 && node.digest !== undefined
            ? { ...node, digest: (node.digest + 1) >>> 0 }
            : node,
        );
        return { ...fn, nodes, code: nodes[0]!.code };
      }),
    };

    expect(() => emit(tampered, analysis, maps)).not.toThrow();
    const passive = runtimeOf(emit(tampered, analysis, maps));
    expect(() => passive(0, [])).toThrow(/integrity/);

    const degrade = runtimeOf(emit(tampered, analysis, maps, { tamper: 'degrade' }));
    const box = sandbox();
    expect(await degrade(0, [], undefined, box)).toBeUndefined();
    expect(box.out).toBe(52);
  });
});
