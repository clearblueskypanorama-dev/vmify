import { parseSync } from 'oxc-parser';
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
import type { ConstantValue, FunctionIR, ModuleIR } from './ir/types.js';
import type { DynamicSuperopSpec } from './isa/dynamic-superops.js';
import { Op, instructionSize } from './isa/spec.js';
import { buildEngineMaps, type EngineMaps } from './isa/maps.js';
import { remapProgramOpcodes } from './isa/remap.js';
import { validateProgram } from './isa/validate.js';
import { deriveSubSeed, normalizeSeed } from './mutation/seed.js';
import { resolveMeshProfile, type MeshProfile, type MeshProfileOverride } from './mesh/profile.js';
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
import { computeDigestChain } from './runtime/integrity.js';
import { DEFAULT_MAX_RESIDENT_NODES, sealProgramNodes } from './runtime/pool.js';
import type { VmFunction, VmProgram } from './runtime/types.js';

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
  /** Lowered standalone module for this target. */
  module: PreparedModuleIR;
}

export interface PreparedModule {
  schemaVersion: 2;
  sourceType: 'module' | 'script';
  mode: CompileMode;
  /** Original source, retained for selective stub splicing. */
  source: string;
  /** Offset where the runtime is inserted (after leading imports). */
  runtimeInsertOffset: number;
  /** Runtime binding name, chosen to avoid module and enclosing-scope bindings. */
  runtimeFnName: string;
  /** Full-mode lowered module; empty in selective mode. */
  module: PreparedModuleIR;
  targets: PreparedTarget[];
  maxCallDepth: number;
}

const SCHEMA_VERSION = 2;
const RUNTIME_BINDING_NAME = TOP_LEVEL_RUNTIME_BINDINGS[0];
const STUB_REST_NAME = STUB_LOCAL_RESERVED[0];
const STUB_SETTER_VALUE = STUB_LOCAL_RESERVED[1];

function emptyModule(sourceType: 'module' | 'script'): PreparedModuleIR {
  return { sourceType, strict: false, constants: [], functions: [] };
}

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
  };
}

function restoreModuleIR(prepared: PreparedModuleIR): ModuleIR {
  return {
    sourceType: prepared.sourceType,
    strict: prepared.strict,
    constants: prepared.constants.map(decodeConstant),
    functions: prepared.functions,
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

  const targets = selectVmifyTargets(code, root, scopes);
  const runtimeFnName = pickFreshIdentifier(
    RUNTIME_BINDING_NAME,
    collectRuntimeBindingNames(
      scopes,
      targets.map((target) => target.start),
    ),
  );
  const preparedTargets: PreparedTarget[] = targets.map((target) => {
    const subParsed = parseSync('target.mjs', target.standaloneSource, {
      sourceType: 'module',
      preserveParens: false,
      showSemanticErrors: true,
    });
    if (subParsed.errors.length > 0) {
      throw new SyntaxError(subParsed.errors[0]?.message ?? 'Failed to parse virtualized target');
    }
    const { module } = lowerProgram(subParsed.program, { sourceType: 'module' });
    return {
      kind: target.kind,
      name: target.name,
      paramCount: target.paramCount,
      start: target.start,
      end: target.end,
      capturedOuter: target.capturedOuter.map((binding) => ({ ...binding })),
      module: prepareModuleIR(module),
    };
  });

  return {
    schemaVersion: SCHEMA_VERSION,
    sourceType,
    mode,
    source: code,
    runtimeInsertOffset: findRuntimeInsertionOffset(root),
    runtimeFnName,
    module: emptyModule(sourceType),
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

function relocateCode(
  code: Uint16Array,
  delta: number,
  superops?: readonly DynamicSuperopSpec[],
): Uint16Array {
  const relocated = new Uint16Array(code);
  let pc = 0;
  while (pc < relocated.length) {
    const op = relocated[pc]!;
    if (op === Op.CALL_DIRECT || op === Op.MAKE_FUNCTION || op === Op.MAKE_CLOSURE) {
      relocated[pc + 2] = relocated[pc + 2]! + delta;
    }
    pc += instructionSize(op, superops);
  }
  return relocated;
}

function relocateFunctionIds(
  fn: VmFunction,
  delta: number,
  superops?: readonly DynamicSuperopSpec[],
): VmFunction {
  if (delta === 0) return fn;
  if (fn.nodes !== undefined && fn.nodes.length > 0) {
    const relocated = fn.nodes.map((node) => ({
      ...node,
      code: relocateCode(node.code, delta, superops),
    }));
    // Relocation rewrites call/closure ids, so an emitted digest chain no
    // longer describes the bytes. Recompute it instead of shipping a stale one.
    const digests = relocated.some((node) => node.digest !== undefined)
      ? computeDigestChain(relocated, fn.chaos)
      : undefined;
    const nodes =
      digests === undefined
        ? relocated
        : relocated.map((node, index) => ({ ...node, digest: digests[index]! }));
    return { ...fn, code: nodes[0]!.code, nodes };
  }
  return { ...fn, code: relocateCode(fn.code, delta, superops) };
}

function mergeSelectivePrograms(subPrograms: readonly VmProgram[]): {
  program: VmProgram;
  entries: { fnId: number; viaFactory: boolean }[];
} {
  const functions: VmFunction[] = [];
  const entries: { fnId: number; viaFactory: boolean }[] = [];
  for (const sub of subPrograms) {
    const targetFn = sub.functions[2];
    if (targetFn !== undefined && targetFn.capturedSlots.length === 0) {
      const base = functions.length;
      entries.push({ fnId: base, viaFactory: false });
      const delta = base - 2;
      for (let i = 2; i < sub.functions.length; i++) {
        functions.push(relocateFunctionIds(sub.functions[i]!, delta, sub.superops));
      }
    } else {
      const base = functions.length;
      entries.push({ fnId: base, viaFactory: true });
      const delta = base - 1;
      for (let i = 1; i < sub.functions.length; i++) {
        functions.push(relocateFunctionIds(sub.functions[i]!, delta, sub.superops));
      }
    }
  }
  return { program: { functions }, entries };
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
  entry: { fnId: number; viaFactory: boolean },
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
    entry.viaFactory
      ? `${runtimeFnName}(${String(entry.fnId)}, [], this, ${envArg}).apply(this, ${argsExpr})`
      : target.capturedOuter.length === 0
        ? `${runtimeFnName}(${String(entry.fnId)}, ${argsExpr}, this)`
        : `${runtimeFnName}(${String(entry.fnId)}, ${argsExpr}, this, ${envArg})`;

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
  runtimeFnName: string,
  maxCallDepth: number,
  seed: number,
  packaging: Packaging,
  profile: MeshProfile,
  envBridge: boolean,
  analysis?: ProgramAnalysis,
  maps?: readonly EngineMaps[],
  chaosPlans?: ReadonlyMap<number, unknown>,
): string {
  const sealed = profile.seal ? sealProgramNodes(program) : program;
  const stringBlinding = profile.keyBlinding ? profile.keyBlindingMode : undefined;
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

/**
 * `fast` keeps the Phase 1 unified engine so its bytes and speed stay stable.
 * `balanced`/`hardened` enable the M2.2 mesh: archetype nodes, per-node
 * engines, `π_k` and the `INV-C1` digest chain.
 */
function compileForPreset(
  module: ModuleIR,
  preset: ObfuscatePreset,
  seed: number,
  nodeCount: number | undefined,
  profile: MeshProfile,
  chaosPlans?: ReadonlyMap<number, unknown>,
): VmProgram {
  if (preset === 'fast') {
    assertNodeCount(preset, nodeCount);
    return compileModule(module, { fuse: true });
  }
  return compileMeshModule(module, {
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
  });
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

  if (prepared.mode === 'full') {
    const module = restoreModuleIR(prepared.module);
    const program = compileForPreset(
      module,
      preset,
      seed,
      options.nodeCount,
      profile,
      chaosPlans,
    );
    const emission = remapForEmission(program, seed, profile);
    const runtimeCode = emitRuntime(
      emission.program,
      runtimeFnName,
      prepared.maxCallDepth,
      seed,
      packaging,
      profile,
      false,
      emission.analysis,
      emission.maps,
      chaosPlans,
    );
    return {
      code: `${runtimeCode}\n${runtimeFnName}(0, [], void 0);\n`,
      metadata: {
        preset,
        mode: prepared.mode,
        seed,
        packaging,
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
        virtualizedFunctions: [],
        profile,
      },
    };
  }

  // Selective stubs merge multiple sub-programs; ephemeral ids would collide,
  // so dynamic superops stay off on this path.
  const selectiveProfile: MeshProfile = { ...profile, dynamicSuperops: false };
  const subPrograms = prepared.targets.map((target) =>
    compileForPreset(
      restoreModuleIR(target.module),
      preset,
      seed,
      options.nodeCount,
      selectiveProfile,
      chaosPlans,
    ),
  );
  const { program, entries } = mergeSelectivePrograms(subPrograms);
  const issues = validateProgram(program);
  if (issues.length > 0) {
    const first = issues[0]!;
    throw new Error(
      `selective merge produced invalid bytecode: ${first.code} at fn ${String(first.fnId)} pc ${String(first.pc)} (${first.message})`,
    );
  }
  const emission = remapForEmission(program, seed, selectiveProfile);
  const runtimeCode = emitRuntime(
    emission.program,
    runtimeFnName,
    prepared.maxCallDepth,
    seed,
    packaging,
    selectiveProfile,
    envBridge,
    emission.analysis,
    emission.maps,
    chaosPlans,
  );

  const edits = prepared.targets
    .map((target, index) => ({
      start: target.start,
      end: target.end,
      replacement: buildStub(target, entries[index]!, runtimeFnName, preserveMetadata),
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
      virtualizedFunctions: prepared.targets.map((target) => target.name || '<anonymous>'),
      profile: selectiveProfile,
    },
  };
}
