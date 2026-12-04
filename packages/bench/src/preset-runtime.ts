import {
  arch,
  isa,
  lowerProgram,
  mesh,
  mutation,
  pack,
  pipeline,
  runtime,
  type MeshProfile,
  type ModuleIR,
} from '@vmify/core';
import { parseSync } from 'oxc-parser';

/**
 * Bench-side mirror of `packages/core/src/prepared.ts` for the v2 register
 * pipeline (`V2-6b`). Bench needs the compiled program plus the emitted bundle
 * so it can measure the same code the product ships, without `runVm`.
 */

export type Preset = 'fast' | 'balanced' | 'hardened';

export interface PresetProgram {
  readonly module: ModuleIR;
  readonly program: runtime.VmProgram;
  readonly profile: MeshProfile;
  readonly chaosPlans: ReadonlyMap<number, unknown>;
  readonly recipe: pipeline.PipelineRecipe;
}

export interface PresetProgramOptions {
  profile?: MeshProfile;
  chaosPlans?: ReadonlyMap<number, unknown>;
  /** Override the recipe's dynamic superop switch (standalone A/B gates). */
  dynamicSuperops?: boolean;
}

export interface PresetBundleOptions {
  runtimeFnName?: string;
  packaging?: 'literal' | 'packed';
  /** Emit `entry.counters()` for instruction accounting. */
  counters?: boolean;
}

export interface CounterRunner {
  (
    id: number,
    args: readonly unknown[],
    thisValue: unknown,
    env?: Record<string, unknown>,
  ): unknown;
  counters: () => Uint32Array;
}

export function counterRunner(code: string, runtimeFnName = '__vmify_run'): CounterRunner {
  return (new Function(`${code}\nreturn ${runtimeFnName};`) as () => CounterRunner)();
}

export function instructionTotal(counters: Uint32Array): number {
  let total = 0;
  for (const count of counters) total += count;
  return total;
}

export function compilePresetProgram(
  source: string,
  preset: Preset,
  seed: number,
  options: PresetProgramOptions = {},
): PresetProgram {
  const parsed = parseSync('bench.mjs', source, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) {
    throw new SyntaxError(parsed.errors[0]?.message ?? 'failed to parse benchmark source');
  }
  const { module } = lowerProgram(parsed.program, { sourceType: 'module' });
  const profile = options.profile ?? mesh.resolveMeshProfile(preset);
  const baseRecipe = pipeline.v2PipelineRecipe(preset);
  const recipe: pipeline.PipelineRecipe =
    options.dynamicSuperops === undefined
      ? baseRecipe
      : { ...baseRecipe, dynamicSuperops: options.dynamicSuperops };
  const chaosPlans =
    options.chaosPlans ??
    runtime.buildChaosPlans(
      seed,
      profile.chaos.engines.map((name) => runtime.chaosEngineIdFor(name)),
    );
  const nodeCount = preset === 'fast' ? recipe.nodeCount : preset === 'balanced' ? 3 : 4;
  const program = pipeline.runRegisterPipeline(module, recipe, {
    seed,
    nodeCount,
    slotPermutation: recipe.slotPermutation && profile.pi,
    engines: recipe.engines && profile.engines,
    ...(recipe.chaos && profile.chaos.enabled
      ? {
          chaos: {
            seed,
            maxHops: profile.chaos.maxHops,
            engines: profile.chaos.engines.map((name) => runtime.chaosEngineIdFor(name)),
            budgetBytes: profile.chaos.budgetBytes,
            boundaryEntanglement: profile.chaos.boundaryEntanglement,
            plans: chaosPlans,
          },
        }
      : {}),
  }).compilation.program;
  return { module, program, profile, chaosPlans, recipe };
}

export function emitPresetBundle(
  built: PresetProgram,
  seed: number,
  options: PresetBundleOptions = {},
): string {
  const { program, profile, chaosPlans } = built;
  const packaging = options.packaging ?? 'literal';
  const runtimeFnName = options.runtimeFnName ?? '__vmify_run';
  const stringBlinding = profile.keyBlinding ? profile.keyBlindingMode : undefined;
  const analysis = profile.isaPermutation ? runtime.analyzeProgram(program) : undefined;
  const maps = profile.isaPermutation ? isa.buildEngineMaps(seed) : undefined;
  const physical = maps === undefined ? program : isa.remapProgramOpcodes(program, maps);
  const sealed = profile.seal ? runtime.sealProgramNodes(physical) : physical;
  const packed =
    packaging === 'packed'
      ? pack.packProgram(sealed, {
          seed,
          ...(stringBlinding === undefined ? {} : { stringBlinding }),
        })
      : undefined;
  return arch.emitRegisterRuntime(sealed, {
    runtimeFnName,
    maxCallDepth: 12_000,
    seed,
    ...(analysis === undefined ? {} : { analysis }),
    ...(maps === undefined ? {} : { maps }),
    ...(packed === undefined ? {} : { packed }),
    ...(stringBlinding === undefined ? {} : { stringBlinding }),
    ...(chaosPlans === undefined ? {} : { chaosPlans }),
    ...(profile.seal ? { maxResidentNodes: runtime.DEFAULT_MAX_RESIDENT_NODES } : {}),
    ...(profile.handlerMba ? { handlerMba: true } : {}),
    ...(profile.mergedHandlers ? { mergedHandlers: true } : {}),
    ...(profile.runtimeSynthesis ? { runtimeSynthesis: true } : {}),
    ...(profile.perCallDecode
      ? {
          perCall: {
            epochKey: mutation.deriveSubSeed(seed, 'percall'),
            mode: profile.keyBlindingMode,
          },
        }
      : {}),
    ...(profile.asyncMeshHopping
      ? {
          asyncHops: {
            budget: profile.asyncHopBudget,
            seed,
            ...(profile.allowPreludeHop ? { allowPrelude: true } : {}),
          },
        }
      : {}),
    ...(profile.fiberInterleaving
      ? {
          fiber: {
            budget: profile.fiberSliceBudget,
            ratio: profile.decoyRatio,
            seed,
          },
        }
      : {}),
    ...(profile.tamperResponse === 'passive' ? {} : { tamper: profile.tamperResponse }),
    ...(options.counters === true ? { counters: true } : {}),
  });
}
