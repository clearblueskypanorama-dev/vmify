import { parseSync } from 'oxc-parser';
import {
  pickFreshIdentifier,
  selectVmifyTargets,
  TOP_LEVEL_RUNTIME_BINDINGS,
} from './frontend/selector.js';
import { buildStub } from './frontend/stub-emitter.js';
import { asNode, asNodes, type AstNode } from './ir/ast.js';
import { lowerProgram } from './ir/lower.js';
import { analyzeScopes, type ScopeGraph } from './ir/scope.js';
import type { ConstantValue, FunctionIR, ModuleEntry, ModuleIR } from './ir/types.js';
import { normalizeSeed } from './mutation/seed.js';
import { resolveMeshProfile, type MeshProfileOverride } from './mesh/profile.js';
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
import { assertPresetNodeCount, compileAndEmitModule } from './pipeline/compile.js';
import type { FeaturePlugin } from './pipeline/types.js';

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
  /** Extra feature plugins appended to the preset recipe (`V2-7.3`). */
  plugins?: readonly FeaturePlugin<unknown>[];
  /** Per-plugin options keyed by `FeaturePlugin.id`. */
  pluginOptions?: Readonly<Record<string, unknown>>;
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
  assertPresetNodeCount(preset, options.nodeCount);
  const seed = normalizeSeed(options.seed);
  const packaging: Packaging =
    options.packaging ?? (preset === 'fast' ? 'literal' : 'packed');
  const preserveMetadata = options.preserveMetadata ?? preset !== 'hardened';
  const runtimeFnName = prepared.runtimeFnName;
  const envBridge =
    prepared.mode === 'selective' &&
    prepared.targets.some((target) => target.capturedOuter.length > 0);

  if (prepared.mode === 'full') {
    const module = restoreModuleIR(prepared.module);
    const compiled = compileAndEmitModule(module, {
      preset,
      seed,
      ...(options.nodeCount === undefined ? {} : { nodeCount: options.nodeCount }),
      profile,
      runtimeFnName,
      packaging,
      maxCallDepth: prepared.maxCallDepth,
      ...(options.plugins === undefined ? {} : { plugins: options.plugins }),
      ...(options.pluginOptions === undefined
        ? {}
        : { pluginOptions: options.pluginOptions }),
    });
    return {
      code: `${compiled.code}\n${runtimeFnName}(0, [], void 0);\n`,
      metadata: {
        preset,
        mode: prepared.mode,
        seed,
        packaging,
        pipelineVersion: compiled.recipe.version,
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
        pipelineVersion: 'v2',
        virtualizedFunctions: [],
        profile,
      },
    };
  }

  // One shared module: target and nested function ids are already unique, so
  // dynamic superops no longer need to be disabled on the selective path.
  const module = restoreModuleIR(prepared.module);
  const compiled = compileAndEmitModule(module, {
    preset,
    seed,
    ...(options.nodeCount === undefined ? {} : { nodeCount: options.nodeCount }),
    profile,
    runtimeFnName,
    packaging,
    maxCallDepth: prepared.maxCallDepth,
    ...(envBridge ? { envBridge: true } : {}),
    ...(options.plugins === undefined ? {} : { plugins: options.plugins }),
    ...(options.pluginOptions === undefined
      ? {}
      : { pluginOptions: options.pluginOptions }),
  });
  const runtimeCode = compiled.code;

  const edits = prepared.targets
    .map((target) => ({
      start: target.start,
      end: target.end,
      replacement: buildStub(
        target,
        target.entryFnId,
        runtimeFnName,
        preserveMetadata,
        profile.zeroIntrinsicCore,
      ),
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
      pipelineVersion: compiled.recipe.version,
      virtualizedFunctions: prepared.targets.map((target) => target.name || '<anonymous>'),
      profile,
    },
  };
}
