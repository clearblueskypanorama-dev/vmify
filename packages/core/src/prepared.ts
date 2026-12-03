import { parseSync } from 'oxc-parser';
import { compileMeshModule, compileModule } from './backends/register.js';
import { selectVmifyTargets } from './frontend/selector.js';
import { asNode, asNodes, type AstNode } from './ir/ast.js';
import { lowerProgram } from './ir/lower.js';
import { analyzeScopes } from './ir/scope.js';
import type { ConstantValue, FunctionIR, ModuleIR } from './ir/types.js';
import { Op, instructionSize } from './isa/spec.js';
import { validateProgram } from './isa/validate.js';
import { normalizeSeed } from './mutation/seed.js';
import {
  assertSupportedOptions,
  DEFAULT_MAX_CALL_DEPTH,
  type CompileMode,
  type ObfuscateOptions,
  type ObfuscatePreset,
  type ObfuscateResult,
  type Packaging,
} from './options.js';
import { packProgram } from './pack/index.js';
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

export interface PreparedTarget {
  kind: 'declaration' | 'expression' | 'arrow';
  name: string;
  paramCount: number;
  start: number;
  end: number;
  capturedOuterNames: string[];
  /** Lowered standalone module for this target. */
  module: PreparedModuleIR;
}

export interface PreparedModule {
  schemaVersion: 1;
  sourceType: 'module' | 'script';
  mode: CompileMode;
  /** Original source, retained for selective stub splicing. */
  source: string;
  /** Offset where the runtime is inserted (after leading imports). */
  runtimeInsertOffset: number;
  /** Full-mode lowered module; empty in selective mode. */
  module: PreparedModuleIR;
  targets: PreparedTarget[];
  maxCallDepth: number;
}

const SCHEMA_VERSION = 1;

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

  if (mode === 'full') {
    const { module } = lowerProgram(root, { sourceType });
    return {
      schemaVersion: SCHEMA_VERSION,
      sourceType,
      mode,
      source: '',
      runtimeInsertOffset: 0,
      module: prepareModuleIR(module),
      targets: [],
      maxCallDepth,
    };
  }

  const scopes = analyzeScopes(root, { sourceType });
  const targets = selectVmifyTargets(code, root, scopes);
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
      capturedOuterNames: [...target.capturedOuterNames],
      module: prepareModuleIR(module),
    };
  });

  return {
    schemaVersion: SCHEMA_VERSION,
    sourceType,
    mode,
    source: code,
    runtimeInsertOffset: findRuntimeInsertionOffset(root),
    module: emptyModule(sourceType),
    targets: preparedTargets,
    maxCallDepth,
  };
}

interface StubTarget {
  readonly kind: 'declaration' | 'expression' | 'arrow';
  readonly name: string;
  readonly paramCount: number;
  readonly capturedOuterNames: readonly string[];
}

function relocateCode(code: Uint16Array, delta: number): Uint16Array {
  const relocated = new Uint16Array(code);
  let pc = 0;
  while (pc < relocated.length) {
    const op = relocated[pc]!;
    if (op === Op.CALL_DIRECT || op === Op.MAKE_FUNCTION || op === Op.MAKE_CLOSURE) {
      relocated[pc + 2] = relocated[pc + 2]! + delta;
    }
    pc += instructionSize(op);
  }
  return relocated;
}

function relocateFunctionIds(fn: VmFunction, delta: number): VmFunction {
  if (delta === 0) return fn;
  if (fn.nodes !== undefined && fn.nodes.length > 0) {
    const relocated = fn.nodes.map((node) => ({ ...node, code: relocateCode(node.code, delta) }));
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
  return { ...fn, code: relocateCode(fn.code, delta) };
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
        functions.push(relocateFunctionIds(sub.functions[i]!, delta));
      }
    } else {
      const base = functions.length;
      entries.push({ fnId: base, viaFactory: true });
      const delta = base - 1;
      for (let i = 1; i < sub.functions.length; i++) {
        functions.push(relocateFunctionIds(sub.functions[i]!, delta));
      }
    }
  }
  return { program: { functions }, entries };
}

function buildStub(
  target: StubTarget,
  entry: { fnId: number; viaFactory: boolean },
  runtimeFnName: string,
  preserveMetadata: boolean,
): string {
  const envArg =
    target.capturedOuterNames.length === 0
      ? 'void 0'
      : `{ ${target.capturedOuterNames.map((n) => `get ${n}() { return ${n}; }`).join(', ')} }`;
  const callExpr = (argsExpr: string): string =>
    entry.viaFactory
      ? `${runtimeFnName}(${String(entry.fnId)}, [], this, ${envArg}).apply(this, ${argsExpr})`
      : target.capturedOuterNames.length === 0
        ? `${runtimeFnName}(${String(entry.fnId)}, ${argsExpr}, this)`
        : `${runtimeFnName}(${String(entry.fnId)}, ${argsExpr}, this, ${envArg})`;
  const params = preserveMetadata
    ? Array.from({ length: target.paramCount }, (_, i) => `_${String(i)}`).join(', ')
    : '';

  if (target.kind === 'declaration') {
    const fnName = target.name ? ` ${target.name}` : '';
    return `function${fnName}(${params}) { return ${callExpr('arguments')}; }`;
  }
  if (target.kind === 'expression') {
    const fnName = preserveMetadata && target.name ? ` ${target.name}` : '';
    return `function${fnName}(${params}) { return ${callExpr('arguments')}; }`;
  }
  const arrow = `((...__a) => ${callExpr('__a')})`;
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
  preset: ObfuscatePreset,
): string {
  const sealed = preset === 'fast' ? program : sealProgramNodes(program);
  const packed = packaging === 'packed' ? packProgram(sealed, { seed }) : undefined;
  return emitStandaloneRuntime(sealed, {
    runtimeFnName,
    maxCallDepth,
    ...(packed ? { packed } : {}),
    ...(preset === 'fast' ? {} : { maxResidentNodes: DEFAULT_MAX_RESIDENT_NODES }),
  });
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
): VmProgram {
  if (preset === 'fast') {
    assertNodeCount(preset, nodeCount);
    return compileModule(module, { fuse: true });
  }
  return compileMeshModule(module, {
    fuse: true,
    archetypes: true,
    nodeCount: resolveNodeCount(preset, nodeCount),
    engines: true,
    pi: true,
    integrity: true,
    chaos: true,
    chaosMaxHops: preset === 'balanced' ? 1 : 3,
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
  assertSupportedOptions(options as ObfuscateOptions);
  const preset: ObfuscatePreset = options.preset ?? 'balanced';
  assertNodeCount(preset, options.nodeCount);
  const seed = normalizeSeed(options.seed);
  const packaging: Packaging =
    options.packaging ?? (preset === 'fast' ? 'literal' : 'packed');
  const preserveMetadata = options.preserveMetadata ?? preset !== 'hardened';
  const runtimeFnName = '__vmify_run';

  if (prepared.mode === 'full') {
    const module = restoreModuleIR(prepared.module);
    const program = compileForPreset(module, preset, seed, options.nodeCount);
    const runtimeCode = emitRuntime(
      program,
      runtimeFnName,
      prepared.maxCallDepth,
      seed,
      packaging,
      preset,
    );
    return {
      code: `${runtimeCode}\n${runtimeFnName}(0, [], void 0);\n`,
      metadata: {
        preset,
        mode: prepared.mode,
        seed,
        packaging,
        virtualizedFunctions: module.functions.map((fn) => fn.name),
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
      },
    };
  }

  const subPrograms = prepared.targets.map((target) =>
    compileForPreset(restoreModuleIR(target.module), preset, seed, options.nodeCount),
  );
  const { program, entries } = mergeSelectivePrograms(subPrograms);
  const issues = validateProgram(program);
  if (issues.length > 0) {
    const first = issues[0]!;
    throw new Error(
      `selective merge produced invalid bytecode: ${first.code} at fn ${String(first.fnId)} pc ${String(first.pc)} (${first.message})`,
    );
  }
  const runtimeCode = emitRuntime(
    program,
    runtimeFnName,
    prepared.maxCallDepth,
    seed,
    packaging,
    preset,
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
    },
  };
}
