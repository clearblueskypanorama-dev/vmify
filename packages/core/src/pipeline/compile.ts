import { emitRegisterRuntime } from '../arch/register/emitter.js';
import { builtinFeaturePlugins } from '../features/registry.js';
import { lowerIntrinsicCalls } from '../ir/intrinsics.js';
import type { ModuleIR } from '../ir/types.js';
import { buildEngineMaps } from '../isa/maps.js';
import { remapProgramOpcodes } from '../isa/remap.js';
import { resolveMeshProfile, type MeshProfile } from '../mesh/profile.js';
import { resolveEngineCount } from '../mesh/engines.js';
import { applyRolling } from '../mesh/rolling.js';
import { deriveSubSeed } from '../mutation/seed.js';
import {
  DEFAULT_MAX_CALL_DEPTH,
  type ObfuscatePreset,
  type Packaging,
} from '../options.js';
import { packProgram } from '../pack/index.js';
import { buildBlindedStringTable, createStringPalette } from '../pack/blind.js';
import { analyzeProgram } from '../runtime/analysis.js';
import { buildChaosPlans } from '../runtime/chaos/plans.js';
import { chaosEngineIdFor } from '../runtime/chaos/registry.js';
import { DEFAULT_MAX_RESIDENT_NODES, sealProgramNodes } from '../runtime/pool.js';
import { applyPoisoning } from '../runtime/poisoning.js';
import type { VmProgram } from '../runtime/types.js';
import { v2PipelineRecipe, type PipelineRecipe } from './presets.js';
import { runRegisterPipeline } from './register.js';
import type { FeaturePlugin, RuntimeHooks } from './types.js';

/**
 * Shared compile/emit entry point for the register pipeline.
 *
 * `prepared.ts` and the bench harness both build the same artifact from a
 * `ModuleIR`; keeping the option mapping here means a new profile feature or
 * emitter switch only has to be wired once.
 */

export interface CompilePresetOptions {
  readonly preset: ObfuscatePreset;
  /** Normalized 32-bit seed. */
  readonly seed: number;
  readonly profile?: MeshProfile;
  readonly nodeCount?: number;
  readonly chaosPlans?: ReadonlyMap<number, unknown>;
  /** Bench A/B override; production recipes come from `v2PipelineRecipe`. */
  readonly dynamicSuperops?: boolean;
  /** Extra feature plugins appended to the preset recipe (`V2-7.3`). */
  readonly plugins?: readonly FeaturePlugin<unknown>[];
  /** Per-plugin options keyed by `FeaturePlugin.id`. */
  readonly pluginOptions?: Readonly<Record<string, unknown>>;
}

export interface EmitPresetOptions {
  readonly seed: number;
  readonly runtimeFnName?: string;
  readonly packaging?: Packaging;
  readonly maxCallDepth?: number;
  readonly envBridge?: boolean;
  readonly hooks?: readonly RuntimeHooks[];
  /** Emit `entry.counters()` for instruction accounting. */
  readonly counters?: boolean;
}

export interface CompiledPresetModule {
  readonly program: VmProgram;
  readonly profile: MeshProfile;
  readonly chaosPlans: ReadonlyMap<number, unknown>;
  readonly recipe: PipelineRecipe;
  readonly hooks: readonly RuntimeHooks[];
  /** Engines that own a hot node (`V2-8b-3b`); empty for frozen presets. */
  readonly hotEngines?: readonly number[];
  /** Per-function hot-node flags aligned with `program` (`V2-8c`). */
  readonly hotNodes?: readonly (readonly boolean[])[];
  /** Engine pool size actually used (`V2-8b-3b`). */
  readonly engineCount?: number;
}

export interface CompiledPresetBundle extends CompiledPresetModule {
  readonly code: string;
}

function maxNodeCount(preset: ObfuscatePreset): number {
  if (preset === 'fast') return 2;
  if (preset === 'balanced') return 16;
  return 32;
}

export function assertPresetNodeCount(
  preset: ObfuscatePreset,
  nodeCount: number | undefined,
): void {
  if (nodeCount === undefined) return;
  if (!Number.isInteger(nodeCount) || nodeCount < 1 || nodeCount > maxNodeCount(preset)) {
    throw new RangeError(
      `nodeCount must be an integer in 1..${String(maxNodeCount(preset))} for preset "${preset}", got ${String(nodeCount)}`,
    );
  }
}

export function resolvePresetNodeCount(
  preset: ObfuscatePreset,
  nodeCount: number | undefined,
): number {
  assertPresetNodeCount(preset, nodeCount);
  if (nodeCount !== undefined) return nodeCount;
  return preset === 'balanced' ? 3 : 4;
}

export function compilePresetModule(
  module: ModuleIR,
  options: CompilePresetOptions,
): CompiledPresetModule {
  const { preset, seed } = options;
  const profile = options.profile ?? resolveMeshProfile(preset);
  const baseRecipe = v2PipelineRecipe(preset);
  const recipe: PipelineRecipe =
    options.dynamicSuperops === undefined
      ? baseRecipe
      : { ...baseRecipe, dynamicSuperops: options.dynamicSuperops };
  const nodeCount =
    preset === 'fast'
      ? recipe.nodeCount
      : resolvePresetNodeCount(preset, options.nodeCount);
  const lowered = profile.zeroIntrinsicCore ? lowerIntrinsicCalls(module) : module;
  const chaosPlans =
    options.chaosPlans ??
    buildChaosPlans(
      seed,
      profile.chaos.engines.map((name) => chaosEngineIdFor(name)),
    );
  const engineCount = resolveEngineCount(lowered, {
    engines: profile.engines,
    thermal: profile.thermalPartition,
    maxEngines: profile.maxEngines,
    seed,
    nodeCount,
  });
  const featurePlugins = builtinFeaturePlugins(profile, seed);
  const compiled = runRegisterPipeline(lowered, recipe, {
    seed,
    nodeCount,
    engineCount,
    featurePlugins,
    slotPermutation: recipe.slotPermutation && profile.pi,
    engines: recipe.engines && profile.engines,
    roleBlindMixing: profile.roleBlindMixing,
    thermalPartition: profile.thermalPartition,
    coldSuperops: profile.coldSuperops,
    reversibleFiberDecoys: profile.reversibleFiberDecoys,
    ...(options.plugins === undefined ? {} : { plugins: options.plugins }),
    ...(options.pluginOptions === undefined
      ? {}
      : { pluginOptions: options.pluginOptions }),
    ...(recipe.chaos && profile.chaos.enabled
      ? {
          chaos: {
            seed,
            maxHops: profile.chaos.maxHops,
            engines: profile.chaos.engines.map((name) => chaosEngineIdFor(name)),
            budgetBytes: profile.chaos.budgetBytes,
            boundaryEntanglement: profile.chaos.boundaryEntanglement,
            rollingFetch: profile.rollingFetch && profile.entangledCanopy,
            hotLoopDomainEncode: profile.hotLoopDomainEncode,
            plans: chaosPlans,
          },
        }
      : {}),
  });
  return {
    program: compiled.compilation.program,
    profile,
    chaosPlans,
    recipe,
    hooks: compiled.hooks,
    hotEngines: compiled.hotEngines,
    hotNodes: compiled.graph.functions.map((fn) => fn.nodes.map((node) => node.isHot)),
    engineCount,
  };
}

export function emitPresetProgram(
  compiled: CompiledPresetModule,
  options: EmitPresetOptions,
): string {
  const { program, profile, chaosPlans } = compiled;
  const { seed } = options;
  const packaging = options.packaging ?? 'literal';
  const stringBlinding = profile.keyBlinding ? profile.keyBlindingMode : undefined;
  const analysis = profile.isaPermutation ? analyzeProgram(program) : undefined;
  const maps = profile.isaPermutation
    ? buildEngineMaps(seed, {
        engineCount: compiled.engineCount ?? profile.maxEngines,
        operandPermutation: profile.operandPermutation,
        mergedHandlers: profile.mergedHandlers,
      })
    : undefined;
  const hotEngines = compiled.hotEngines ?? [];
  const rolled = applyRolling(program, {
    seed,
    enabled: profile.rollingFetch && profile.entangledCanopy,
    hotEngines,
    ...(compiled.hotNodes === undefined ? {} : { hotNodes: compiled.hotNodes }),
    ...(program.superops === undefined ? {} : { superops: program.superops }),
  });
  const physical = maps === undefined ? rolled : remapProgramOpcodes(rolled, maps, { seed });
  const sealed = profile.seal ? sealProgramNodes(physical) : physical;
  const poisoned = applyPoisoning(sealed, {
    seed,
    constRecord: profile.constRecord,
  });
  const palette = profile.constRecord
    ? createStringPalette(buildBlindedStringTable(poisoned, seed).keys())
    : undefined;
  const omitDigest = profile.tamperResponse === 'degrade';
  const packed =
    packaging === 'packed'
      ? packProgram(poisoned, {
          seed,
          ...(stringBlinding === undefined ? {} : { stringBlinding }),
          ...(palette === undefined ? {} : { palette }),
          ...(omitDigest ? { omitDigest: true } : {}),
        })
      : undefined;
  return emitRegisterRuntime(poisoned, {
    runtimeFnName: options.runtimeFnName ?? '__vmify_run',
    maxCallDepth: options.maxCallDepth ?? DEFAULT_MAX_CALL_DEPTH,
    seed,
    ...(profile.zeroIntrinsicCore ? { zeroIntrinsicCore: true } : {}),
    ...(profile.captureIntrinsics ? { captureIntrinsics: true } : {}),
    ...(profile.dispatcherTopology === 'polymorphic'
      ? { dispatcherTopology: 'polymorphic' as const }
      : {}),
    ...(hotEngines.length === 0
      ? {}
      : { nodeSlices: true, hotEngines }),
    ...(options.envBridge === true ? { envBridge: true } : {}),
    ...(options.hooks === undefined || options.hooks.length === 0
      ? {}
      : { hooks: options.hooks }),
    ...(analysis === undefined ? {} : { analysis }),
    ...(maps === undefined ? {} : { maps }),
    ...(packed === undefined ? {} : { packed }),
    ...(stringBlinding === undefined ? {} : { stringBlinding }),
    ...(palette === undefined ? {} : { palette: palette.chars }),
    ...(chaosPlans === undefined ? {} : { chaosPlans }),
    ...(profile.seal ? { maxResidentNodes: DEFAULT_MAX_RESIDENT_NODES } : {}),
    ...(profile.handlerMba ? { handlerMba: true } : {}),
    ...(profile.mergedHandlers ? { mergedHandlers: true } : {}),
    ...(profile.runtimeSynthesis ? { runtimeSynthesis: true } : {}),
    ...(profile.perCallDecode
      ? {
          perCall: {
            epochKey: deriveSubSeed(seed, 'percall'),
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
    ...(profile.reversibleFiberDecoys ? { reversibleFiberDecoys: true } : {}),
    ...(profile.tamperResponse === 'passive' ? {} : { tamper: profile.tamperResponse }),
    ...(options.counters === true ? { counters: true } : {}),
  });
}

export function compileAndEmitModule(
  module: ModuleIR,
  options: CompilePresetOptions & EmitPresetOptions,
): CompiledPresetBundle {
  const compiled = compilePresetModule(module, options);
  const hooks = options.hooks ?? compiled.hooks;
  const code = emitPresetProgram(compiled, {
    seed: options.seed,
    ...(options.runtimeFnName === undefined ? {} : { runtimeFnName: options.runtimeFnName }),
    ...(options.packaging === undefined ? {} : { packaging: options.packaging }),
    ...(options.maxCallDepth === undefined ? {} : { maxCallDepth: options.maxCallDepth }),
    ...(options.envBridge === true ? { envBridge: true } : {}),
    ...(hooks.length === 0 ? {} : { hooks }),
    ...(options.counters === true ? { counters: true } : {}),
  });
  return { ...compiled, code };
}
