import { Op } from '../isa/spec.js';
import { plainNodeCodes } from './pool.js';
import type { VmNodeCode, VmProgram } from './types.js';
import { usedOpcodesOfCode } from './used.js';

/**
 * Derived view of what a compiled program contains (`V2-7c-3`). Helper groups
 * build on first reference (`HelperGraph`), so this type no longer doubles as a
 * manual tree-shaking table.
 */
export interface ProgramFeatures {
  readonly hasAsync: boolean;
  readonly hasMesh: boolean;
  readonly hasHandlers: boolean;
  readonly hasEngines: boolean;
  readonly hasChaos: boolean;
  readonly hasNodePool: boolean;
  readonly hasPermutation: boolean;
  readonly needsSlotRemap: boolean;
  readonly hasIntegrity: boolean;
  /** Cold-node Rolling Fetch masks (`V2-8c`). */
  readonly hasRolling: boolean;
  readonly needsClass: boolean;
  readonly needsClosures: boolean;
  readonly needsArgs: boolean;
  readonly needsSpread: boolean;
  readonly needsArrayRest: boolean;
  readonly needsObjRest: boolean;
  readonly needsNumeric: boolean;
  readonly needsGlobals: boolean;
  readonly needsTdz: boolean;
}

function hasAny(set: ReadonlySet<number>, ops: readonly number[]): boolean {
  return ops.some((op) => set.has(op));
}

export function analyzeProgramFeatures(
  program: VmProgram,
  used: ReadonlySet<number>,
): ProgramFeatures {
  const hasAsync = program.functions.some((fn) => fn.isAsync === true) || used.has(Op.AWAIT);
  const hasMesh = program.functions.some((fn) => fn.nodes !== undefined && fn.nodes.length > 0);
  const hasHandlers = program.functions.some(
    (fn) =>
      (fn.handlers?.length ?? 0) > 0 ||
      (fn.nodes?.some((node) => node.handlers.length > 0) ?? false),
  );
  const nodesOf = (): VmNodeCode[] =>
    program.functions.flatMap((fn) => (fn.nodes === undefined ? [] : [...fn.nodes]));
  const hasEngines = program.functions.some(
    (fn) => fn.engine !== undefined || (fn.nodes?.some((node) => node.engine !== undefined) ?? false),
  );
  const hasChaos = program.functions.some(
    (fn) => fn.chaos !== undefined && fn.chaos.length > 0,
  );
  const hasNodePool = nodesOf().some((node) => node.sealed === true);
  const hasPermutation = nodesOf().some(
    (node) => node.permutation !== undefined && node.permutation.length > 0,
  );
  const hasCrossCatch = nodesOf().some((node) =>
    node.handlers.some((handler) => handler.catchNode !== undefined),
  );
  const needsSlotRemap = hasPermutation && (used.has(Op.MESH_JUMP) || hasCrossCatch);
  const hasIntegrity = nodesOf().some((node) => node.digest !== undefined);
  const hasRolling = nodesOf().some((node) => node.rolling === true);
  const needsClass = hasAny(used, [
    Op.MAKE_CLASS,
    Op.GET_SUPER,
    Op.CALL_SUPER,
    Op.SUPER_CALL,
    Op.SUPER_CALL_ARGS,
  ]);
  const needsClosures =
    needsClass ||
    hasAny(used, [
      Op.MAKE_FUNCTION,
      Op.MAKE_CLOSURE,
      Op.CALL,
      Op.CALL_ARGS,
      Op.CALL_METHOD,
      Op.NEW,
      Op.NEW_ARGS,
      Op.SET_HOME,
    ]);
  const needsArgs = used.has(Op.GET_ARGS);
  const needsSpread = used.has(Op.OBJ_SPREAD);
  const needsArrayRest = used.has(Op.ARRAY_REST);
  const needsObjRest = used.has(Op.OBJECT_REST);
  const needsNumeric = hasAny(used, [Op.INC, Op.DEC, Op.POST_INC, Op.POST_DEC]);
  const needsGlobals = hasAny(used, [Op.LOAD_GLOBAL, Op.STORE_GLOBAL, Op.TYPEOF_GLOBAL]);
  const needsTdz =
    needsGlobals ||
    hasAny(used, [Op.LOAD_UNINIT, Op.CHECK_TDZ, Op.CELL_GET, Op.TYPEOF]);

  return {
    hasAsync,
    hasMesh,
    hasHandlers,
    hasEngines,
    hasChaos,
    hasNodePool,
    hasPermutation,
    needsSlotRemap,
    hasIntegrity,
    hasRolling,
    needsClass,
    needsClosures,
    needsArgs,
    needsSpread,
    needsArrayRest,
    needsObjRest,
    needsNumeric,
    needsGlobals,
    needsTdz,
  };
}

/**
 * Logical-opcode view of a compiled program (`docs/IR.md` §4.16, `D25`).
 *
 * The emitter needs this after `remapProgramOpcodes` has replaced opcode words
 * with physical ids, so it must be computed before the remap and passed in.
 */
export interface ProgramAnalysis {
  readonly usedOpcodes: ReadonlySet<number>;
  readonly engineOpcodes: ReadonlyMap<number, ReadonlySet<number>>;
  readonly features: ProgramFeatures;
}

export function analyzeProgram(program: VmProgram): ProgramAnalysis {
  const usedOpcodes = new Set<number>();
  const engineOpcodes = new Map<number, Set<number>>();
  const superops = program.superops;

  program.functions.forEach((fn, fnId) => {
    if (fn.nodes !== undefined && fn.nodes.length > 0) {
      const codes = plainNodeCodes(fn, fnId);
      fn.nodes.forEach((node, nodeIndex) => {
        const code = codes[nodeIndex]!;
        usedOpcodesOfCode(code, usedOpcodes, superops);
        usedOpcodesOfCode(
          code,
          engineSet(engineOpcodes, node.engine ?? fn.engine ?? 0),
          superops,
        );
      });
      return;
    }
    usedOpcodesOfCode(fn.code, usedOpcodes, superops);
    usedOpcodesOfCode(fn.code, engineSet(engineOpcodes, fn.engine ?? 0), superops);
  });

  return {
    usedOpcodes,
    engineOpcodes,
    features: analyzeProgramFeatures(program, usedOpcodes),
  };
}

function engineSet(
  sets: Map<number, Set<number>>,
  engine: number,
): Set<number> {
  let set = sets.get(engine);
  if (set === undefined) {
    set = new Set<number>();
    sets.set(engine, set);
  }
  return set;
}
