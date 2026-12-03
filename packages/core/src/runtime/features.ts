import { Op } from '../isa/spec.js';
import type { VmNodeCode, VmProgram } from './types.js';

/**
 * What the standalone runtime has to include for a program. One value object
 * replaces the positional boolean set that used to thread through emission:
 * every arm and helper asks this instead of re-deriving flags from `used`.
 */
export interface RuntimeFeatures {
  readonly hasAsync: boolean;
  readonly hasMesh: boolean;
  readonly hasHandlers: boolean;
  readonly hasEngines: boolean;
  readonly hasChaos: boolean;
  readonly hasNodePool: boolean;
  readonly hasPermutation: boolean;
  readonly needsSlotRemap: boolean;
  readonly hasIntegrity: boolean;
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

export function detectRuntimeFeatures(
  program: VmProgram,
  used: ReadonlySet<number>,
): RuntimeFeatures {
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
