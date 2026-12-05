import {
  lowerProgram,
  mesh,
  pipeline,
  runtime,
  type MeshProfile,
  type MeshProfileOverride,
  type ModuleIR,
  type ObfuscatePreset,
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
  readonly hooks: readonly pipeline.RuntimeHooks[];
  readonly hotEngines?: readonly number[];
  readonly engineCount?: number;
}

export interface PresetProgramOptions {
  profile?: MeshProfileOverride;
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
  const compiled = pipeline.compilePresetModule(module, {
    preset: preset as ObfuscatePreset,
    seed,
    ...(options.profile === undefined
      ? {}
      : { profile: mesh.resolveMeshProfile(preset as ObfuscatePreset, options.profile) }),
    ...(options.chaosPlans === undefined ? {} : { chaosPlans: options.chaosPlans }),
    ...(options.dynamicSuperops === undefined
      ? {}
      : { dynamicSuperops: options.dynamicSuperops }),
  });
  return {
    module,
    program: compiled.program,
    profile: compiled.profile,
    chaosPlans: compiled.chaosPlans,
    recipe: compiled.recipe,
    hooks: compiled.hooks,
    ...(compiled.hotEngines === undefined ? {} : { hotEngines: compiled.hotEngines }),
    ...(compiled.engineCount === undefined ? {} : { engineCount: compiled.engineCount }),
  };
}

export function emitPresetBundle(
  built: PresetProgram,
  seed: number,
  options: PresetBundleOptions = {},
): string {
  return pipeline.emitPresetProgram(built, {
    seed,
    ...(options.runtimeFnName === undefined ? {} : { runtimeFnName: options.runtimeFnName }),
    ...(options.packaging === undefined ? {} : { packaging: options.packaging }),
    ...(options.counters === true ? { counters: true } : {}),
    ...(built.hooks === undefined || built.hooks.length === 0 ? {} : { hooks: built.hooks }),
  });
}
