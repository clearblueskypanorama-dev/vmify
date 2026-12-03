import { DEFAULT_MAX_CALL_DEPTH } from '../options.js';
import type { PackedProgram } from '../pack/index.js';
import { detectRuntimeFeatures, type RuntimeFeatures } from './features.js';
import { buildOpcodeArmMap, buildOpcodeCases } from './emit/cases.js';
import { emitChaosSupport } from './emit/chaos.js';
import {
  emitAsyncSupport,
  emitEntryPoint,
  emitFrame,
  type EngineCases,
} from './emit/frame.js';
import { emitIntegritySupport } from './emit/integrity.js';
import { emitPrelude } from './emit/prelude.js';
import { emitNodePoolSupport } from './emit/pool.js';
import { serializeFunction } from './emit/serialize.js';
import { emitUnpackDecoder } from './emit/unpack.js';
import { DEFAULT_MAX_RESIDENT_NODES, plainNodeCodes } from './pool.js';
import type { ChaosEngineId, VmProgram } from './types.js';
import { collectUsedOpcodes, usedOpcodesOfCode } from './used.js';

export interface EmitRuntimeOptions {
  /** Runtime function name invoked by stubs/entry. Default: '__vmify_run'. */
  runtimeFnName?: string;
  /** Maximum virtual call stack depth. Default: 9600. */
  maxCallDepth?: number;
  /**
   * Packed program payload. When present, the function table is decoded at
   * startup instead of being emitted as literals.
   */
  packed?: PackedProgram;
  /** Resident node cap for the emitted `NodePool` (`M2.4`). Default: 4. */
  maxResidentNodes?: number;
  /**
   * Emit the bidirectional `env` store path (`M2.5`). Off by default so the
   * Phase 1/full-mode runtime bytes stay unchanged.
   */
  envBridge?: boolean;
}

/**
 * Generates a self-contained, CSP-safe (zero `eval`/`new Function`),
 * tree-shaken JS Register VM runtime containing ONLY the opcode handlers and
 * helpers referenced by `program`.
 *
 * The pieces live under `emit/`: `serialize` (function literals), `prelude`
 * (helper groups), `cases` (per-domain opcode arms) and `frame` (frames,
 * dispatch loop, async resume, entry point). This function only assembles them
 * in emission order.
 */
export function emitStandaloneRuntime(
  program: VmProgram,
  options: EmitRuntimeOptions = {},
): string {
  const fnName = options.runtimeFnName ?? '__vmify_run';
  const maxCallDepth = options.maxCallDepth ?? DEFAULT_MAX_CALL_DEPTH;
  const used = collectUsedOpcodes(program);
  const features = detectRuntimeFeatures(program, used);
  const engines = collectEngineCases(program, features);

  const lines: string[] = [];
  lines.push(`const ${fnName} = (() => {`);
  if (options.packed !== undefined) {
    lines.push(...emitUnpackDecoder(options.packed.compressed, features.hasChaos, features.hasNodePool));
    lines.push(
      `  const _P = _u(${JSON.stringify(options.packed.payload)}, ${String(options.packed.key)});`,
    );
  } else {
    lines.push(`  const _P = [${program.functions.map(serializeFunction).join(',')}];`);
  }
  lines.push(`  const _D = ${String(maxCallDepth)};`);
  const chaosEngines = collectChaosEngines(program);
  if (chaosEngines.length > 0) lines.push(...emitChaosSupport(chaosEngines));
  if (features.hasNodePool) {
    lines.push(
      ...emitNodePoolSupport(options.maxResidentNodes ?? DEFAULT_MAX_RESIDENT_NODES),
    );
  }
  lines.push(...emitIntegritySupport(features));
  lines.push(...emitPrelude(features, options.envBridge === true));
  lines.push(
    ...emitFrame(
      features,
      engines === undefined
        ? { cases: buildOpcodeCases(used, features) }
        : { engines },
    ),
  );
  lines.push(...emitAsyncSupport(features));
  lines.push(...emitEntryPoint(features));
  lines.push('})();');

  return lines.join('\n');
}

/**
 * Groups reachable opcodes by archetype engine. Single-node functions (small
 * helpers and fallbacks) feed engine 0 so their handlers stay reachable.
 */
function collectEngineCases(
  program: VmProgram,
  features: RuntimeFeatures,
): EngineCases[] | undefined {  if (!features.hasEngines) return undefined;
  const sets = new Map<number, Set<number>>();
  const add = (engine: number, code: Uint16Array): void => {
    let set = sets.get(engine);
    if (set === undefined) {
      set = new Set<number>();
      sets.set(engine, set);
    }
    usedOpcodesOfCode(code, set);
  };
  for (const [fnId, fn] of program.functions.entries()) {
    if (fn.nodes !== undefined && fn.nodes.length > 0) {
      const codes = plainNodeCodes(fn, fnId);
      fn.nodes.forEach((node, nodeIndex) => add(node.engine ?? 0, codes[nodeIndex]!));
    } else {
      add(fn.engine ?? 0, fn.code);
    }
  }
  const arms = buildOpcodeArmMap(features);
  return [...sets.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([id, opcodes]) => ({
      id,
      arms: [...arms.entries()]
        .filter(([opcode]) => opcodes.has(opcode))
        .map(([, arm]) => arm),
    }));
}

/** Chaos engines actually referenced by the program, sorted for stable output. */
function collectChaosEngines(program: VmProgram): ChaosEngineId[] {
  const engines = new Set<ChaosEngineId>();
  for (const fn of program.functions) {
    for (const edge of fn.chaos ?? []) {
      for (const hop of edge.hops) engines.add(hop.engine);
    }
  }
  return [...engines].sort((left, right) => left - right);
}
