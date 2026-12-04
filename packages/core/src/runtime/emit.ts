import { DEFAULT_MAX_CALL_DEPTH } from '../options.js';
import type { PackedProgram } from '../pack/index.js';
import { buildBlindedStringTable, type StringBlindingMode } from '../pack/blind.js';
import type { EngineMaps } from '../isa/maps.js';
import { deriveSubSeed } from '../mutation/seed.js';
import { createSeededPrng } from '../mutation/prng.js';
import type { ProgramAnalysis } from './analysis.js';
import { detectRuntimeFeatures, type RuntimeFeatures } from './features.js';
import { buildOpcodeArmMap, buildOpcodeCases, formatOpcodeArm } from './emit/cases.js';
import { emitStringBlindSupport } from './codegen/blind.js';
import { emitChaosSupport } from './codegen/chaos.js';
import {
  emitAsyncSupport,
  emitEntryPoint,
  emitFrame,
  type EngineCases,
} from './emit/frame.js';
import { emitFiberSupport } from './codegen/fiber.js';
import { emitPerCallSupport } from './codegen/percall.js';
import { emitIntegritySupport } from './codegen/integrity.js';
import {
  emitSynthesisSupport,
  hasSynthesisTarget,
  type SynthesisOptions,
} from './codegen/synthesis.js';
import { emitPrelude } from './emit/prelude.js';
import { emitNodePoolSupport } from './codegen/pool.js';
import { serializeFunction } from './emit/serialize.js';
import { buildSuperopArms } from './emit/superops.js';
import { formatMergedArm, selectMergeGroups } from './codegen/merge.js';
import type { MbaOptions } from './codegen/mba.js';
import { emitUnpackDecoder } from './codegen/unpack.js';
import { DEFAULT_MAX_RESIDENT_NODES, plainNodeCodes } from './pool.js';
import type { DynamicSuperopSpec } from '../isa/dynamic-superops.js';
import type {
  ChaosEngineId,
  AsyncHopPolicy,
  FiberPolicy,
  PerCallPolicy,
  TamperPolicy,
  VmProgram,
} from './types.js';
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
  /** Logical opcode view captured before `remapProgramOpcodes` (`M3.1`). */
  analysis?: ProgramAnalysis;
  /** Per-engine physical opcode tables (`M3.1`). */
  maps?: readonly EngineMaps[];
  /** Normalized seed for arm-order shuffling (`M3.1`). */
  seed?: number;
  /** Mask literal string constants (`M3.1`); packed output carries the tag. */
  stringBlinding?: StringBlindingMode;
  /** Per-engine chaos build plans (`M3.2b`); required for engine 4. */
  chaosPlans?: ReadonlyMap<number, unknown>;
  /** Fused handler table (`M3.3a`); defaults to `program.superops`. */
  superops?: readonly DynamicSuperopSpec[];
  /** Emit MBA variants for `ADD_I32`/`SUB_I32`/`BIT_XOR` (`M3.3b`). */
  handlerMba?: boolean;
  /** Merge cold data/control handler arms (`M3.3b`). */
  mergedHandlers?: boolean;
  /** Async mesh handoff (`M4.2`). Omit to keep every cross-node jump synchronous. */
  asyncHops?: AsyncHopPolicy;
  /** Sync fiber interleaving (`M4.3`). Omit to keep the trampoline synchronous. */
  fiber?: FiberPolicy;
  /** Per-call string decode (`M4.4`). Requires string blinding. */
  perCall?: PerCallPolicy;
  /** Lv.2 handler synthesis (`M4.5`); off keeps the output CSP-safe. */
  runtimeSynthesis?: boolean;
  /** `INV-C1` mismatch response (`M4.5`). Default: `passive`. */
  tamper?: TamperPolicy;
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
  if (
    program.functions.some((fn) => fn.physical === true) &&
    (options.analysis === undefined || options.maps === undefined)
  ) {
    throw new RangeError(
      'emitStandaloneRuntime requires analysis and maps for a program with physical opcodes',
    );
  }
  const superops = options.superops ?? program.superops;
  const used =
    options.analysis?.usedOpcodes ??
    collectUsedOpcodes(
      superops === program.superops
        ? program
        : { functions: program.functions, ...(superops === undefined ? {} : { superops }) },
    );
  // Structural flags must come from the final (possibly sealed) program; only
  // the opcode sets are carried over from the pre-remap analysis.
  const features = detectRuntimeFeatures(program, used);
  const hops =
    options.asyncHops !== undefined && features.hasAsync && features.hasMesh
      ? options.asyncHops
      : undefined;
  const fiber =
    options.fiber !== undefined && features.hasMesh ? options.fiber : undefined;
  const perCall =
    options.perCall !== undefined && options.stringBlinding !== undefined
      ? options.perCall
      : undefined;
  const mba: MbaOptions | undefined =
    options.handlerMba === true ? { enabled: true, seed: options.seed ?? 0 } : undefined;
  const synthesis: SynthesisOptions | undefined =
    options.runtimeSynthesis === true && hasSynthesisTarget(used)
      ? { seed: options.seed ?? 0, ...(mba === undefined ? {} : { mba }) }
      : undefined;
  const engines = collectEngineCases(
    program,
    features,
    options.analysis,
    options.maps,
    options.seed ?? 0,
    superops,
    mba,
    options.mergedHandlers === true,
    hops,
    fiber,
    perCall,
    synthesis,
  );

  const lines: string[] = [];
  lines.push(`const ${fnName} = (() => {`);
  const blindedTable =
    options.stringBlinding !== undefined && options.packed === undefined
      ? buildBlindedStringTable(program, options.seed ?? 0)
      : undefined;
  const blinded =
    blindedTable !== undefined && blindedTable.size > 0
      ? {
          table: blindedTable,
          mode: options.stringBlinding!,
        }
      : undefined;
  if (blinded !== undefined) lines.push(...emitStringBlindSupport(blinded.mode, perCall !== undefined));
  if (options.packed !== undefined) {
    lines.push(
      ...emitUnpackDecoder(
        options.packed.compressed,
        features.hasChaos,
        features.hasNodePool,
        options.stringBlinding,
        perCall !== undefined,
      ),
    );
    lines.push(
      `  const _P = _u(${JSON.stringify(options.packed.payload)}, ${String(options.packed.key)});`,
    );
  } else {
    const literal = blinded === undefined ? {} : { blinded };
    lines.push(
      `  const _P = [${program.functions.map((fn) => serializeFunction(fn, literal)).join(',')}];`,
    );
  }
  lines.push(`  const _D = ${String(maxCallDepth)};`);
  if (hops !== undefined) {
    lines.push(`  const _HOP = { b: ${String(hops.budget)}, s: ${String(hops.seed)} };`);
  }
  if (fiber !== undefined) {
    lines.push(...emitFiberSupport(fiber));
  }
  if (perCall !== undefined) {
    lines.push(...emitPerCallSupport(perCall));
  }
  const chaosEngines = collectChaosEngines(program);
  if (chaosEngines.includes(4) && options.chaosPlans?.get(4) === undefined) {
    throw new RangeError('emitStandaloneRuntime requires chaosPlans for chaos engine 4');
  }
  if (chaosEngines.length > 0) {
    lines.push(
      ...emitChaosSupport(chaosEngines, {
        seed: options.seed ?? 0,
        ...(options.chaosPlans === undefined ? {} : { plans: options.chaosPlans }),
      }),
    );
  }
  if (features.hasNodePool) {
    lines.push(
      ...emitNodePoolSupport(options.maxResidentNodes ?? DEFAULT_MAX_RESIDENT_NODES),
    );
  }
  if (features.hasNodePool || perCall !== undefined) {
    // One destructive release path: pop each frame once and run every per-frame
    // cleanup in a fixed order. Callers must use `_rel`, never `_re`/`_xr`.
    lines.push(
      `  const _rel = (fs) => { while (fs.length > 0) { const f = fs.pop();${
        perCall === undefined ? '' : ' _xl(f);'
      }${features.hasNodePool ? ' _nr(f.fid, f.nd);' : ''} } };`,
    );
  }
  lines.push(...emitIntegritySupport(features, options.tamper));
  if (synthesis !== undefined) lines.push(...emitSynthesisSupport(synthesis));
  lines.push(...emitPrelude(features, options.envBridge === true, perCall !== undefined));
  lines.push(
    ...emitFrame(
      features,
      engines === undefined
        ? {
            cases: [
              ...buildOpcodeCases(
                used,
                features,
                mba,
                hops,
                fiber,
                perCall !== undefined,
                synthesis,
              ),
              ...buildSuperopArms(superops, used),
            ],
            ...(hops === undefined ? {} : { hops }),
            ...(fiber === undefined ? {} : { fiber }),
            ...(perCall === undefined ? {} : { perCall }),
          }
        : {
            engines,
            ...(hops === undefined ? {} : { hops }),
            ...(fiber === undefined ? {} : { fiber }),
            ...(perCall === undefined ? {} : { perCall }),
          },
    ),
  );
  lines.push(...emitAsyncSupport(features, hops, perCall));
  lines.push(...emitEntryPoint(features, hops, fiber, perCall, synthesis));
  lines.push('})();');

  return lines.join('\n');
}

/**
 * Groups reachable opcodes by archetype engine. Single-node functions (small
 * helpers and fallbacks) feed engine 0 so their handlers stay reachable.
 *
 * With `maps`, `case` labels are the engine's physical ids and the arm order is
 * a seeded shuffle; without maps (fast/non-preset) the logical ISA order is
 * kept so existing output stays byte-identical.
 */
function collectEngineCases(
  program: VmProgram,
  features: RuntimeFeatures,
  analysis: ProgramAnalysis | undefined,
  maps: readonly EngineMaps[] | undefined,
  seed: number,
  superops?: readonly DynamicSuperopSpec[],
  mba?: MbaOptions,
  mergedHandlers?: boolean,
  hops?: AsyncHopPolicy,
  fiber?: FiberPolicy,
  perCall?: PerCallPolicy,
  synthesis?: SynthesisOptions,
): EngineCases[] | undefined {
  if (!features.hasEngines) return undefined;
  const sets = analysis?.engineOpcodes ?? scanEngineOpcodes(program, superops);
  const bodies = buildOpcodeArmMap(features, mba, hops, fiber, perCall !== undefined, synthesis);
  return [...sets.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([id, opcodes]) => {
      const map = maps?.[id];
      if (maps !== undefined && map === undefined) {
        throw new RangeError(`No ISA map for engine ${String(id)}`);
      }
      const ordered = [...bodies.keys()].filter((opcode) => opcodes.has(opcode));
      if (map !== undefined) shuffle(ordered, deriveSubSeed(seed, `arm-order:${String(id)}`));
      const physicalOf = (logical: number): number => {
        if (map === undefined) return logical;
        const physical = map.enc[logical];
        if (physical === undefined) {
          throw new RangeError(`No physical opcode for logical ${String(logical)}`);
        }
        return physical;
      };
      const groups =
        mergedHandlers === true && (id === 0 || id === 1 || id === 2)
          ? selectMergeGroups(ordered, deriveSubSeed(seed, `merge-engine:${String(id)}`))
          : [];
      const merged = new Set(groups.flat());
      const arms = ordered
        .filter((opcode) => !merged.has(opcode))
        .map((opcode) => formatOpcodeArm(physicalOf(opcode), bodies.get(opcode)!));
      for (const group of groups) {
        arms.push(formatMergedArm(group, physicalOf, perCall !== undefined, mba));
      }
      arms.push(...buildSuperopArms(superops, opcodes, physicalOf));
      if (map !== undefined) shuffle(arms, deriveSubSeed(seed, `arm-layout:${String(id)}`));
      return { id, arms };
    });
}

function scanEngineOpcodes(
  program: VmProgram,
  superops?: readonly DynamicSuperopSpec[],
): Map<number, Set<number>> {
  const sets = new Map<number, Set<number>>();
  const add = (engine: number, code: Uint16Array): void => {
    let set = sets.get(engine);
    if (set === undefined) {
      set = new Set<number>();
      sets.set(engine, set);
    }
    usedOpcodesOfCode(code, set, superops);
  };
  for (const [fnId, fn] of program.functions.entries()) {
    if (fn.nodes !== undefined && fn.nodes.length > 0) {
      const codes = plainNodeCodes(fn, fnId);
      fn.nodes.forEach((node, nodeIndex) => add(node.engine ?? 0, codes[nodeIndex]!));
    } else {
      add(fn.engine ?? 0, fn.code);
    }
  }
  return sets;
}

function shuffle<T>(values: T[], seed: number): void {
  const prng = createSeededPrng(seed);
  for (let index = values.length - 1; index > 0; index--) {
    const swap = prng.nextInt(index + 1);
    const value = values[index]!;
    values[index] = values[swap]!;
    values[swap] = value;
  }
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
