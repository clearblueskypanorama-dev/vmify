import { parseSync } from 'oxc-parser';
import { compileModule } from './backends/register.js';
import { selectVmifyTargets, type SelectedTarget } from './frontend/selector.js';
import { asNode, asNodes, type AstNode } from './ir/ast.js';
import { lowerProgram } from './ir/lower.js';
import { analyzeScopes } from './ir/scope.js';
import { Op, instructionSize } from './isa/spec.js';
import {
  assertSupportedOptions,
  DEFAULT_MAX_CALL_DEPTH,
  type CompileMode,
  type ObfuscateOptions,
  type ObfuscatePreset,
  type ObfuscateResult,
  type Packaging,
} from './options.js';
import { normalizeSeed } from './mutation/seed.js';
import { packProgram } from './pack/index.js';
import { emitStandaloneRuntime } from './runtime/emit.js';
import type { VmFunction, VmProgram } from './runtime/types.js';

export * from './options.js';
export * from './ir/index.js';
export * as isa from './isa/index.js';
export * from './backends/index.js';
export * as frontend from './frontend/index.js';
export * as mesh from './mesh/index.js';
export * as mutation from './mutation/index.js';
export * as pack from './pack/index.js';
export * as runtime from './runtime/index.js';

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
    const nodes = fn.nodes.map((node) => ({ ...node, code: relocateCode(node.code, delta) }));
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
    // Index 0: synthetic <module>; Index 1: __vmify_factory; Index 2: actual target function.
    const targetFn = sub.functions[2];
    if (targetFn !== undefined && targetFn.capturedSlots.length === 0) {
      // Fast path: target needs no outer cells, so drop both <module> and factory wrapper.
      const base = functions.length;
      entries.push({ fnId: base, viaFactory: false });
      const delta = base - 2;
      for (let i = 2; i < sub.functions.length; i++) {
        functions.push(relocateFunctionIds(sub.functions[i]!, delta));
      }
    } else {
      // Self-capturing target (e.g. recursive declaration / named expression): keep
      // __vmify_factory (index 1) so the target's self-cell is initialized on the virtual stack.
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
  target: SelectedTarget,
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
 * Compiles JavaScript source into a CSP-safe VM-obfuscated output.
 *
 * - `mode: 'selective'` (default): virtualizes functions marked with `"use vmify"`,
 *   keeping surrounding native code and ESM exports intact.
 * - `mode: 'full'`: virtualizes the entire module body into a standalone VM bundle.
 */
export function obfuscate(code: string, options: ObfuscateOptions = {}): ObfuscateResult {
  assertSupportedOptions(options);
  const preset: ObfuscatePreset = options.preset ?? 'balanced';
  const mode: CompileMode = options.mode ?? 'selective';
  const sourceType = options.sourceType ?? 'module';
  const seed = normalizeSeed(options.seed);
  const maxCallDepth = options.maxCallDepth ?? DEFAULT_MAX_CALL_DEPTH;
  const preserveMetadata = options.preserveMetadata ?? preset !== 'hardened';
  const packaging: Packaging =
    options.packaging ?? (preset === 'fast' ? 'literal' : 'packed');

  const emitRuntime = (program: VmProgram, runtimeFnName: string): string => {
    const packed = packaging === 'packed' ? packProgram(program, { seed }) : undefined;
    return emitStandaloneRuntime(program, {
      runtimeFnName,
      maxCallDepth,
      ...(packed ? { packed } : {}),
    });
  };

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
    const { module } = lowerProgram(root, { sourceType: 'module' });
    const program = compileModule(module, { fuse: true });
    const runtimeFnName = '__vmify_run';
    const runtimeCode = emitRuntime(program, runtimeFnName);
    const output = `${runtimeCode}\n${runtimeFnName}(0, [], void 0);\n`;
    return {
      code: output,
      metadata: {
        preset,
        mode,
        seed,
        packaging,
        virtualizedFunctions: module.functions.map((fn) => fn.name),
      },
    };
  }

  // Selective mode: extract `"use vmify"` targets, compile them into one merged
  // tree-shaken VM program, and splice native metadata-preserving stubs in place.
  const scopes = analyzeScopes(root, { sourceType });
  const targets = selectVmifyTargets(code, root, scopes);
  if (targets.length === 0) {
    return {
      code,
      metadata: {
        preset,
        mode,
        seed,
        packaging,
        virtualizedFunctions: [],
      },
    };
  }

  const subPrograms: VmProgram[] = targets.map((target) => {
    const subParsed = parseSync('target.mjs', target.standaloneSource, {
      sourceType: 'module',
      preserveParens: false,
      showSemanticErrors: true,
    });
    if (subParsed.errors.length > 0) {
      throw new SyntaxError(subParsed.errors[0]?.message ?? 'Failed to parse virtualized target');
    }
    const { module } = lowerProgram(subParsed.program, { sourceType: 'module' });
    return compileModule(module, { fuse: true });
  });

  const { program, entries } = mergeSelectivePrograms(subPrograms);
  const runtimeFnName = '__vmify_run';
  const runtimeCode = emitRuntime(program, runtimeFnName);

  // Apply stub replacements right-to-left so source offsets stay valid.
  const edits = targets
    .map((target, index) => ({
      start: target.start,
      end: target.end,
      replacement: buildStub(target, entries[index]!, runtimeFnName, preserveMetadata),
    }))
    .sort((a, b) => b.start - a.start);

  const insertAt = findRuntimeInsertionOffset(root);
  let rewritten = code;
  for (const edit of edits) {
    rewritten = rewritten.slice(0, edit.start) + edit.replacement + rewritten.slice(edit.end);
  }
  const prefix = rewritten.slice(0, insertAt);
  const suffix = rewritten.slice(insertAt);
  const output =
    prefix.length > 0 ? `${prefix}\n${runtimeCode}\n${suffix}` : `${runtimeCode}\n${suffix}`;

  return {
    code: output,
    metadata: {
      preset,
      mode,
      seed,
      packaging,
      virtualizedFunctions: targets.map((target) => target.name || '<anonymous>'),
    },
  };
}
