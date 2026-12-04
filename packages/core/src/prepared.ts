import { parseSync } from 'oxc-parser';
import { emitRegisterRuntime } from './arch/register/emitter.js';
import { compileMeshModule, compileModule } from './backends/register.js';
import {
  pickFreshIdentifier,
  selectVmifyTargets,
  STUB_LOCAL_RESERVED,
  TOP_LEVEL_RUNTIME_BINDINGS,
} from './frontend/selector.js';
import { asNode, asNodes, type AstNode } from './ir/ast.js';
import { lowerProgram } from './ir/lower.js';
import { analyzeScopes, type ScopeGraph } from './ir/scope.js';
import type { ConstantValue, FunctionIR, ModuleEntry, ModuleIR } from './ir/types.js';
import { buildEngineMaps, type EngineMaps } from './isa/maps.js';
import { remapProgramOpcodes } from './isa/remap.js';
import { validateProgram } from './isa/validate.js';
import { deriveSubSeed, normalizeSeed } from './mutation/seed.js';
import { resolveMeshProfile, type MeshProfile, type MeshProfileOverride } from './mesh/profile.js';
import { v2PipelineRecipe, type PipelineVersion } from './pipeline/presets.js';
import { runRegisterPipeline } from './pipeline/register.js';
import type { RuntimeHooks } from './pipeline/types.js';
import {
  assertSupportedOptions,
  DEFAULT_MAX_CALL_DEPTH,
  profileOverrideOf,
  type CompileMode,
  type ObfuscateOptions,
  type ObfuscatePreset,
  type ObfuscateResult,
  type Packaging,
} from './options.js';
import { packProgram } from './pack/index.js';
import { chaosEngineIdFor } from './runtime/chaos/registry.js';
import { buildChaosPlans } from './runtime/chaos/plans.js';
import { analyzeProgram, type ProgramAnalysis } from './runtime/analysis.js';
import { emitStandaloneRuntime } from './runtime/emit.js';
import { DEFAULT_MAX_RESIDENT_NODES, sealProgramNodes } from './runtime/pool.js';
import type { VmProgram } from './runtime/types.js';

export interface PrepareOptions {
  sourceType?: 'module' | 'script';
  mode?: CompileMode;
  maxCallDepth?: number;
}

export interface SynthesizeOptions {
  preset?: ObfuscatePreset;
  seed?: number | string;
  packaging?: Packaging;
  preserveMetadata?: boolean;
  /** Logical mesh node cap; see `ObfuscateOptions.nodeCount`. */
  nodeCount?: number;
  /** Declarative synthesis override; rejected for `preset: 'fast'`. */
  profile?: MeshProfileOverride;
  /** Compatibility aliases normalized into `profile` (`D37`). */
  fiberInterleaving?: boolean;
  perCallDecode?: boolean;
  runtimeSynthesis?: boolean;
  allowPreludeHop?: boolean;
  aggressiveTrap?: boolean;
  degradeOnTamper?: boolean;
}

/** JSON-safe constant; numbers are strings so NaN/Infinity/-0 survive. */
export type PreparedConstant =
  | { kind: 'null' }
  | { kind: 'undefined' }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'number'; value: string }
  | { kind: 'bigint'; value: string }
  | { kind: 'string'; value: string }
  | { kind: 'regexp'; pattern: string; flags: string };

export interface PreparedModuleIR {
  sourceType: 'module' | 'script';
  strict: boolean;
  constants: PreparedConstant[];
  functions: FunctionIR[];
  entries?: readonly ModuleEntry[];
}

export interface PreparedOuterBinding {
  name: string;
  /** Writes go through a setter; immutable bindings stay getter-only. */
  assignable: boolean;
}

export interface PreparedTarget {
  kind: 'declaration' | 'expression' | 'arrow';
  name: string;
  paramCount: number;
  start: number;
  end: number;
  capturedOuter: PreparedOuterBinding[];
  /** Function id of this target inside the shared selective module. */
  entryFnId: number;
}

export interface PreparedModule {
  schemaVersion: 3;
  sourceType: 'module' | 'script';
  mode: CompileMode;
  /** Original source, retained for selective stub splicing. */
  source: string;
  /** Offset where the runtime is inserted (after leading imports). */
  runtimeInsertOffset: number;
  /** Runtime binding name, chosen to avoid module and enclosing-scope bindings. */
  runtimeFnName: string;
  /** Lowered module: the full program, or the shared selective target module. */
  module: PreparedModuleIR;
  targets: PreparedTarget[];
  maxCallDepth: number;
}

const SCHEMA_VERSION = 3;
const RUNTIME_BINDING_NAME = TOP_LEVEL_RUNTIME_BINDINGS[0];
const STUB_REST_NAME = STUB_LOCAL_RESERVED[0];
const STUB_SETTER_VALUE = STUB_LOCAL_RESERVED[1];

function encodeConstant(constant: ConstantValue): PreparedConstant {
  if (constant.kind !== 'number') return constant;
  const value = constant.value;
  if (Number.isNaN(value)) return { kind: 'number', value: 'NaN' };
  if (value === Infinity) return { kind: 'number', value: 'Infinity' };
  if (value === -Infinity) return { kind: 'number', value: '-Infinity' };
  if (Object.is(value, -0)) return { kind: 'number', value: '-0' };
  return { kind: 'number', value: String(value) };
}

function decodeConstant(constant: PreparedConstant): ConstantValue {
  if (constant.kind !== 'number') return constant;
  switch (constant.value) {
    case 'NaN':
      return { kind: 'number', value: NaN };
    case 'Infinity':
      return { kind: 'number', value: Infinity };
    case '-Infinity':
      return { kind: 'number', value: -Infinity };
    case '-0':
      return { kind: 'number', value: -0 };
    default:
      return { kind: 'number', value: Number(constant.value) };
  }
}

function prepareModuleIR(module: ModuleIR): PreparedModuleIR {
  return {
    sourceType: module.sourceType,
    strict: module.strict,
    constants: module.constants.map(encodeConstant),
    functions: module.functions,
    ...(module.entries === undefined
      ? {}
      : { entries: module.entries.map((entry) => ({ ...entry })) }),
  };
}

function restoreModuleIR(prepared: PreparedModuleIR): ModuleIR {
  return {
    sourceType: prepared.sourceType,
    strict: prepared.strict,
    constants: prepared.constants.map(decodeConstant),
    functions: prepared.functions,
    ...(prepared.entries === undefined
      ? {}
      : { entries: prepared.entries.map((entry) => ({ ...entry })) }),
  };
}

function findRuntimeInsertionOffset(program: AstNode): number {
  let offset = 0;
  for (const stmt of asNodes(program.body)) {
    if (stmt.type === 'ImportDeclaration') {
      if (typeof stmt.end === 'number') offset = stmt.end;
      continue;
    }
    break;
  }
  return offset;
}

/**
 * Names the inserted runtime binding must not shadow: module-level bindings plus
 * everything lexically enclosing each target (the stub replaces the target, so
 * its body sits in the enclosing scope).
 */
function collectRuntimeBindingNames(
  scopes: ScopeGraph,
  targetStarts: readonly number[],
): Set<string> {
  const namesByScope = new Map<number, string[]>();
  for (const binding of scopes.bindings) {
    const list = namesByScope.get(binding.scopeId) ?? [];
    list.push(binding.name);
    namesByScope.set(binding.scopeId, list);
  }
  const names = new Set<string>();
  const addChain = (scopeId: number | null): void => {
    let current = scopeId;
    while (current !== null) {
      for (const name of namesByScope.get(current) ?? []) names.add(name);
      current = scopes.scopes[current]?.parentId ?? null;
    }
  };
  addChain(scopes.scopes.find((scope) => scope.kind === 'global')?.id ?? null);
  for (const start of targetStarts) {
    const fnScope = scopes.scopes.find(
      (scope) => scope.kind === 'function' && scope.start === start,
    );
    if (fnScope !== undefined) addChain(fnScope.parentId);
  }
  return names;
}

/**
 * Parses and lowers source once, producing a JSON-serializable module that
 * `synthesizeFromIR` can recompile per seed without re-parsing.
 */
export function prepareIR(code: string, options: PrepareOptions = {}): PreparedModule {
  assertSupportedOptions(options as ObfuscateOptions);
  const mode: CompileMode = options.mode ?? 'selective';
  const sourceType = options.sourceType ?? 'module';
  const maxCallDepth = options.maxCallDepth ?? DEFAULT_MAX_CALL_DEPTH;
  if (maxCallDepth <= 0 || !Number.isInteger(maxCallDepth)) {
    throw new RangeError(`maxCallDepth must be a positive integer, got ${String(maxCallDepth)}`);
  }

  const filename = sourceType === 'module' ? 'input.mjs' : 'input.cjs';
  const parsed = parseSync(filename, code, {
    sourceType,
    preserveParens: false,
    showSemanticErrors: true,
  });
  if (parsed.errors.length > 0) {
    const first = parsed.errors[0];
    throw new SyntaxError(first?.message ?? 'Failed to parse input JavaScript');
  }
  const root = asNode(parsed.program)!;
  const scopes = analyzeScopes(root, { sourceType });

  if (mode === 'full') {
    const { module } = lowerProgram(root, { sourceType });
    return {
      schemaVersion: SCHEMA_VERSION,
      sourceType,
      mode,
      source: '',
      runtimeInsertOffset: 0,
      runtimeFnName: pickFreshIdentifier(
        RUNTIME_BINDING_NAME,
        collectRuntimeBindingNames(scopes, []),
      ),
      module: prepareModuleIR(module),
      targets: [],
      maxCallDepth,
    };
  }

  const targets = selectVmifyTargets(root, scopes);
  const runtimeFnName = pickFreshIdentifier(
    RUNTIME_BINDING_NAME,
    collectRuntimeBindingNames(
      scopes,
      targets.map((target) => target.start),
    ),
  );
  // Targets are always lowered with module semantics, matching the old
  // standalone wrapper parse. Selective script input only keeps its native
  // surrounding code; `with`/direct-eval checks run in the selector first.
  const lowered = lowerProgram(root, {
    sourceType: 'module',
    targetStarts: targets.map((target) => target.start),
  }).module;
  const entries = lowered.entries ?? [];
  if (entries.length !== targets.length) {
    throw new RangeError('selective lowering did not produce one entry per target');
  }
  const preparedTargets: PreparedTarget[] = targets.map((target, index) => ({
    kind: target.kind,
    name: target.name,
    paramCount: target.paramCount,
    start: target.start,
    end: target.end,
    capturedOuter: target.capturedOuter.map((binding) => ({ ...binding })),
    entryFnId: entries[index]!.fnId,
  }));

  return {
    schemaVersion: SCHEMA_VERSION,
    sourceType,
    mode,
    source: code,
    runtimeInsertOffset: findRuntimeInsertionOffset(root),
    runtimeFnName,
    module: prepareModuleIR(lowered),
    targets: preparedTargets,
    maxCallDepth,
  };
}

interface StubTarget {
  readonly kind: 'declaration' | 'expression' | 'arrow';
  readonly name: string;
  readonly paramCount: number;
  readonly capturedOuter: readonly PreparedOuterBinding[];
}

/**
 * Builds the live `env` bridge. Accessors use arrows because a method getter
 * would bind its own empty `arguments`, breaking an outer `arguments` capture.
 * The object is rebuilt on every stub call so `export`ed and hoisted
 * declarations keep observing the same native bindings.
 */
function buildEnv(target: StubTarget, taken: Set<string>): string {
  if (target.capturedOuter.length === 0) return 'void 0';
  const valueName = pickFreshIdentifier(STUB_SETTER_VALUE, taken);
  taken.add(valueName);
  const entries = target.capturedOuter.map(({ name, assignable }) => {
    const setter = assignable ? `, set: (${valueName}) => { ${name} = ${valueName}; }` : '';
    return `${JSON.stringify(name)}: { get: () => ${name}${setter}, enumerable: true, configurable: false }`;
  });
  return `Object.defineProperties(Object.create(null), { ${entries.join(', ')} })`;
}

/**
 * Metadata parameters must not shadow captured names or other stub-local
 * identifiers, otherwise env getters would read stub params instead of outer
 * bindings.
 */
function buildParams(target: StubTarget, preserveMetadata: boolean, taken: Set<string>): string {
  if (!preserveMetadata) return '';
  const reserved = new Set<string>([...taken, ...STUB_LOCAL_RESERVED]);
  const params: string[] = [];
  for (let index = 0; index < target.paramCount; index++) {
    const param = pickFreshIdentifier(`_${String(index)}`, reserved);
    reserved.add(param);
    taken.add(param);
    params.push(param);
  }
  return params.join(', ');
}

function buildStub(
  target: StubTarget,
  entryFnId: number,
  runtimeFnName: string,
  preserveMetadata: boolean,
): string {
  const taken = new Set<string>([
    runtimeFnName,
    ...target.capturedOuter.map((binding) => binding.name),
  ]);
  const params = buildParams(target, preserveMetadata, taken);
  const restName =
    target.kind === 'arrow'
      ? pickFreshIdentifier(STUB_REST_NAME, new Set<string>([...taken, STUB_SETTER_VALUE]))
      : undefined;
  if (restName !== undefined) taken.add(restName);
  const envArg = buildEnv(target, taken);
  const callExpr = (argsExpr: string): string =>
    target.capturedOuter.length === 0
      ? `${runtimeFnName}(${String(entryFnId)}, ${argsExpr}, this)`
      : `${runtimeFnName}(${String(entryFnId)}, ${argsExpr}, this, ${envArg})`;

  if (target.kind === 'declaration') {
    const fnName = target.name ? ` ${target.name}` : '';
    return `function${fnName}(${params}) { return ${callExpr('arguments')}; }`;
  }
  if (target.kind === 'expression') {
    const fnName = preserveMetadata && target.name ? ` ${target.name}` : '';
    return `function${fnName}(${params}) { return ${callExpr('arguments')}; }`;
  }
  const arrow = `((...${restName!}) => ${callExpr(restName!)})`;
  if (preserveMetadata && target.paramCount > 0) {
    return `Object.defineProperty(${arrow}, "length", { value: ${String(target.paramCount)}, configurable: true })`;
  }
  return arrow;
}

function emitRuntime(
  program: VmProgram,
  pipelineVersion: PipelineVersion,
  runtimeFnName: string,
  maxCallDepth: number,
  seed: number,
  packaging: Packaging,
  profile: MeshProfile,
  envBridge: boolean,
  analysis?: ProgramAnalysis,
  maps?: readonly EngineMaps[],
  chaosPlans?: ReadonlyMap<number, unknown>,
  hooks?: readonly RuntimeHooks[],
): string {
  const stringBlinding = profile.keyBlinding ? profile.keyBlindingMode : undefined;
  if (pipelineVersion === 'v2') {
    const sealed = profile.seal ? sealProgramNodes(program) : program;
    const v2Packed =
      packaging === 'packed'
        ? packProgram(sealed, {
            seed,
            ...(stringBlinding === undefined ? {} : { stringBlinding }),
          })
        : undefined;
    return emitRegisterRuntime(sealed, {
      runtimeFnName,
      maxCallDepth,
      seed,
      ...(envBridge ? { envBridge: true } : {}),
      ...(hooks === undefined || hooks.length === 0 ? {} : { hooks }),
      ...(analysis === undefined ? {} : { analysis }),
      ...(maps === undefined ? {} : { maps }),
      ...(v2Packed === undefined ? {} : { packed: v2Packed }),
      ...(stringBlinding === undefined ? {} : { stringBlinding }),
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
      ...(profile.tamperResponse === 'passive' ? {} : { tamper: profile.tamperResponse }),
    });
  }
  const sealed = profile.seal ? sealProgramNodes(program) : program;
  const packed =
    packaging === 'packed'
      ? packProgram(sealed, {
          seed,
          ...(stringBlinding === undefined ? {} : { stringBlinding }),
        })
      : undefined;
  return emitStandaloneRuntime(sealed, {
    runtimeFnName,
    maxCallDepth,
    ...(packed ? { packed } : {}),
    ...(profile.seal ? { maxResidentNodes: DEFAULT_MAX_RESIDENT_NODES } : {}),
    ...(envBridge ? { envBridge: true } : {}),
    ...(analysis === undefined ? {} : { analysis }),
    ...(maps === undefined ? {} : { maps }),
    ...(chaosPlans === undefined ? {} : { chaosPlans }),
    ...(sealed.superops === undefined ? {} : { superops: sealed.superops }),
    ...(profile.handlerMba ? { handlerMba: true } : {}),
    ...(profile.mergedHandlers ? { mergedHandlers: true } : {}),
    ...(stringBlinding === undefined ? {} : { stringBlinding }),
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
    ...(profile.perCallDecode
      ? {
          perCall: {
            epochKey: deriveSubSeed(seed, 'percall'),
            mode: profile.keyBlindingMode,
          },
        }
      : {}),
    ...(profile.runtimeSynthesis ? { runtimeSynthesis: true } : {}),
    ...(profile.tamperResponse === 'passive' ? {} : { tamper: profile.tamperResponse }),
    seed,
  });
}

interface EmissionProgram {
  readonly program: VmProgram;
  readonly analysis?: ProgramAnalysis;
  readonly maps?: readonly EngineMaps[];
}

/**
 * Stage 4 order (`docs/IR.md` §4.16): analyze the logical program, remap
 * opcodes, then seal/pack/emit. `fast` keeps the logical path so its bytes and
 * literal golden stay unchanged.
 */
function remapForEmission(program: VmProgram, seed: number, profile: MeshProfile): EmissionProgram {
  if (!profile.isaPermutation) return { program };
  const analysis = analyzeProgram(program);
  const maps = buildEngineMaps(seed);
  return { program: remapProgramOpcodes(program, maps), analysis, maps };
}

interface PresetCompilation {
  readonly program: VmProgram;
  readonly pipelineVersion: PipelineVersion;
  readonly hooks?: readonly RuntimeHooks[];
}

/**
 * `V2-3b-2` moves `fast` onto the v2 graph → register compiler pipeline. The
 * mesh presets stay on the v1 mesh compiler until `V2-4`/`V2-5`. The recipe
 * decides only the build; `mesh/profile.ts` still decides the features.
 */
function compileForPreset(
  module: ModuleIR,
  preset: ObfuscatePreset,
  seed: number,
  nodeCount: number | undefined,
  profile: MeshProfile,
  packaging: Packaging,
  chaosPlans?: ReadonlyMap<number, unknown>,
): PresetCompilation {
  const recipe = v2PipelineRecipe(preset, packaging);
  if (recipe !== undefined) {
    assertNodeCount(preset, nodeCount);
    const resolvedNodeCount =
      preset === 'fast' ? recipe.nodeCount : resolveNodeCount(preset, nodeCount);
    const pipeline = runRegisterPipeline(module, recipe, {
      seed,
      nodeCount: resolvedNodeCount,
      slotPermutation: recipe.slotPermutation && profile.pi,
      engines: recipe.engines && profile.engines,
      ...(recipe.chaos && profile.chaos.enabled
        ? {
            chaos: {
              seed,
              maxHops: profile.chaos.maxHops,
              engines: profile.chaos.engines.map((name) => chaosEngineIdFor(name)),
              budgetBytes: profile.chaos.budgetBytes,
              boundaryEntanglement: profile.chaos.boundaryEntanglement,
              ...(chaosPlans === undefined ? {} : { plans: chaosPlans }),
            },
          }
        : {}),
    });
    return {
      program: pipeline.compilation.program,
      pipelineVersion: recipe.version,
      hooks: pipeline.hooks,
    };
  }
  if (preset === 'fast') {
    assertNodeCount(preset, nodeCount);
    return {
      program: compileModule(module, { fuse: true }),
      pipelineVersion: 'legacy',
    };
  }
  return {
    program: compileMeshModule(module, {
      fuse: true,
      archetypes: true,
      nodeCount: resolveNodeCount(preset, nodeCount),
      engines: profile.engines,
      pi: profile.pi,
      integrity: profile.integrity,
      chaos: profile.chaos.enabled,
      chaosMaxHops: profile.chaos.maxHops,
      chaosEngines: profile.chaos.engines.map((name) => chaosEngineIdFor(name)),
      chaosBudgetBytes: profile.chaos.budgetBytes,
      boundaryEntanglement: profile.chaos.boundaryEntanglement,
      dynamicSuperops: profile.dynamicSuperops,
      ...(chaosPlans === undefined ? {} : { chaosPlans }),
      seed,
    }),
    pipelineVersion: 'legacy',
  };
}

function maxNodeCount(preset: ObfuscatePreset): number {
  if (preset === 'fast') return 2;
  if (preset === 'balanced') return 16;
  return 32;
}

function assertNodeCount(preset: ObfuscatePreset, nodeCount: number | undefined): void {
  if (nodeCount === undefined) return;
  if (!Number.isInteger(nodeCount) || nodeCount < 1 || nodeCount > maxNodeCount(preset)) {
    throw new RangeError(
      `nodeCount must be an integer in 1..${String(maxNodeCount(preset))} for preset "${preset}", got ${String(nodeCount)}`,
    );
  }
}

function resolveNodeCount(preset: ObfuscatePreset, nodeCount: number | undefined): number {
  assertNodeCount(preset, nodeCount);
  if (nodeCount !== undefined) return nodeCount;
  return preset === 'balanced' ? 3 : 4;
}

/** Recompiles a prepared module with synthesis-owned options. */
export function synthesizeFromIR(
  prepared: PreparedModule,
  options: SynthesizeOptions = {},
): ObfuscateResult {
  if (prepared.schemaVersion !== SCHEMA_VERSION) {
    throw new RangeError(
      `PreparedModule schemaVersion ${String(prepared.schemaVersion)} is not supported`,
    );
  }
  if (
    typeof prepared.runtimeFnName !== 'string' ||
    !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(prepared.runtimeFnName)
  ) {
    throw new RangeError('PreparedModule.runtimeFnName is missing or not a JS identifier');
  }
  assertSupportedOptions(options as ObfuscateOptions);
  const preset: ObfuscatePreset = options.preset ?? 'balanced';
  const profile = resolveMeshProfile(preset, profileOverrideOf(options as ObfuscateOptions, preset));
  assertNodeCount(preset, options.nodeCount);
  const seed = normalizeSeed(options.seed);
  const packaging: Packaging =
    options.packaging ?? (preset === 'fast' ? 'literal' : 'packed');
  const preserveMetadata = options.preserveMetadata ?? preset !== 'hardened';
  const runtimeFnName = prepared.runtimeFnName;
  const envBridge =
    prepared.mode === 'selective' &&
    prepared.targets.some((target) => target.capturedOuter.length > 0);
  const chaosPlans = buildChaosPlans(
    seed,
    profile.chaos.engines.map((name) => chaosEngineIdFor(name)),
  );
  const requestedPipeline: PipelineVersion =
    v2PipelineRecipe(preset, packaging) === undefined ? 'legacy' : 'v2';

  if (prepared.mode === 'full') {
    const module = restoreModuleIR(prepared.module);
    const compilation = compileForPreset(
      module,
      preset,
      seed,
      options.nodeCount,
      profile,
      packaging,
      chaosPlans,
    );
    const emission = remapForEmission(compilation.program, seed, profile);
    const runtimeCode = emitRuntime(
      emission.program,
      compilation.pipelineVersion,
      runtimeFnName,
      prepared.maxCallDepth,
      seed,
      packaging,
      profile,
      false,
      emission.analysis,
      emission.maps,
      chaosPlans,
      compilation.hooks,
    );
    return {
      code: `${runtimeCode}\n${runtimeFnName}(0, [], void 0);\n`,
      metadata: {
        preset,
        mode: prepared.mode,
        seed,
        packaging,
        pipelineVersion: compilation.pipelineVersion,
        virtualizedFunctions: module.functions.map((fn) => fn.name),
        profile,
      },
    };
  }

  if (prepared.targets.length === 0) {
    return {
      code: prepared.source,
      metadata: {
        preset,
        mode: prepared.mode,
        seed,
        packaging,
        pipelineVersion: requestedPipeline,
        virtualizedFunctions: [],
        profile,
      },
    };
  }

  // One shared module: target and nested function ids are already unique, so
  // dynamic superops no longer need to be disabled on the selective path.
  const module = restoreModuleIR(prepared.module);
  const compilation = compileForPreset(
    module,
    preset,
    seed,
    options.nodeCount,
    profile,
    packaging,
    chaosPlans,
  );
  const program = compilation.program;
  const issues = validateProgram(program);
  if (issues.length > 0) {
    const first = issues[0]!;
    throw new Error(
      `selective module produced invalid bytecode: ${first.code} at fn ${String(first.fnId)} pc ${String(first.pc)} (${first.message})`,
    );
  }
  const emission = remapForEmission(program, seed, profile);
  const runtimeCode = emitRuntime(
    emission.program,
    compilation.pipelineVersion,
    runtimeFnName,
    prepared.maxCallDepth,
    seed,
    packaging,
    profile,
    envBridge,
    emission.analysis,
    emission.maps,
    chaosPlans,
    compilation.hooks,
  );

  const edits = prepared.targets
    .map((target) => ({
      start: target.start,
      end: target.end,
      replacement: buildStub(target, target.entryFnId, runtimeFnName, preserveMetadata),
    }))
    .sort((a, b) => b.start - a.start);

  let rewritten = prepared.source;
  for (const edit of edits) {
    rewritten = rewritten.slice(0, edit.start) + edit.replacement + rewritten.slice(edit.end);
  }
  const insertAt = prepared.runtimeInsertOffset;
  const prefix = rewritten.slice(0, insertAt);
  const suffix = rewritten.slice(insertAt);
  const output =
    prefix.length > 0 ? `${prefix}\n${runtimeCode}\n${suffix}` : `${runtimeCode}\n${suffix}`;

  return {
    code: output,
    metadata: {
      preset,
      mode: prepared.mode,
      seed,
      packaging,
      pipelineVersion: compilation.pipelineVersion,
      virtualizedFunctions: prepared.targets.map((target) => target.name || '<anonymous>'),
      profile,
    },
  };
}
