import { Op, instructionSize } from '../isa/spec.js';
import { deriveSubSeed } from '../mutation/seed.js';
import type { DynamicSuperopSpec } from '../isa/dynamic-superops.js';
import type { VmFunction, VmProgram } from '../runtime/types.js';

/**
 * Rolling Fetch eligibility and root-key assignment (`V2-8c`).
 *
 * Only mesh functions whose cross-node transfers are all chaos edges can mask
 * cold node opcodes: a plain `MESH_JUMP` or a cross-node catch handler would
 * need a key delta that c-2 does not emit. Hot-engine nodes stay plaintext.
 */
export interface RollingOptions {
  readonly seed: number;
  readonly enabled: boolean;
  readonly hotEngines?: readonly number[];
  /** Per-function hot-node flags from the graph (`V2-8c`). */
  readonly hotNodes?: readonly (readonly boolean[])[];
  readonly superops?: readonly DynamicSuperopSpec[];
}

function hasMeshJump(
  fn: VmFunction,
  superops: readonly DynamicSuperopSpec[] | undefined,
): boolean {
  for (const node of fn.nodes ?? []) {
    const code = node.code;
    let pc = 0;
    while (pc < code.length) {
      const op = code[pc]!;
      if (op === Op.MESH_JUMP) return true;
      pc += instructionSize(op, superops);
    }
  }
  return false;
}

function hasCrossNodeCatch(fn: VmFunction): boolean {
  return (fn.nodes ?? []).some((node) =>
    node.handlers.some((handler) => handler.catchNode !== undefined),
  );
}

function stripKeys(fn: VmFunction): VmFunction {
  if (fn.chaos === undefined) return fn;
  return {
    ...fn,
    chaos: fn.chaos.map((edge) => ({
      hops: edge.hops.map((hop) =>
        hop.key === undefined
          ? hop
          : { engine: hop.engine, ticket: hop.ticket, prog: hop.prog },
      ),
    })),
  };
}

export function applyRolling(program: VmProgram, options: RollingOptions): VmProgram {
  const superops = options.superops ?? program.superops;
  const hot = new Set(options.hotEngines ?? []);
  let changed = false;
  const functions = program.functions.map((fn, fnId) => {
    const hotNodeAt = (index: number): boolean =>
      options.hotNodes?.[fnId]?.[index] === true;
    const coldNodes =
      fn.nodes?.filter(
        (node, index) =>
          !hotNodeAt(index) && !hot.has(node.engine ?? fn.engine ?? 0),
      ) ?? [];
    const eligible =
      options.enabled &&
      fn.nodes !== undefined &&
      fn.nodes.length > 0 &&
      !hasMeshJump(fn, superops) &&
      !hasCrossNodeCatch(fn) &&
      (fn.chaos === undefined ||
        fn.chaos.every((edge) => edge.targetRoute !== undefined)) &&
      coldNodes.length > 0;
    if (!eligible) {
      const stripped = stripKeys(fn);
      if (stripped !== fn) changed = true;
      return stripped;
    }
    const nodes = fn.nodes!.map((node, index) => {
      const engine = node.engine ?? fn.engine ?? 0;
      if (hotNodeAt(index) || hot.has(engine) || node.rolling === true) return node;
      changed = true;
      return { ...node, rolling: true };
    });
    const chaos = fn.chaos?.map((edge) => {
      if (edge.targetRoute === undefined) return edge;
      const targetNode = edge.targetRoute >>> 16;
      const key =
        (deriveSubSeed(options.seed, `rk:${String(fnId)}:${String(targetNode)}`) ^
          edge.targetRoute) >>>
        0;
      return {
        targetRoute: edge.targetRoute,
        hops: edge.hops.map((hop, index) =>
          index === edge.hops.length - 1
            ? { ...hop, key }
            : { ...hop, key: hop.key ?? 0 },
        ),
      };
    });
    if (fn.rootKey === undefined) changed = true;
    return {
      ...fn,
      code: nodes[0]!.code,
      nodes,
      rootKey: fn.rootKey ?? (deriveSubSeed(options.seed, `rk:${String(fnId)}:0`) >>> 0),
      ...(chaos === undefined ? {} : { chaos }),
    };
  });
  const rolled = changed ? { ...program, functions } : program;
  validateRollingProgram(rolled, superops);
  return rolled;
}

/**
 * Enforces the Rolling Fetch preconditions: a rolling node has no plain
 * `MESH_JUMP`, no cross-node catch handler, a function root key, and every chaos
 * hop carries a key ticket (`V2-8c`).
 */
export function validateRollingProgram(
  program: VmProgram,
  superops: readonly DynamicSuperopSpec[] | undefined = program.superops,
): void {
  program.functions.forEach((fn, fnId) => {
    if (fn.nodes?.some((node) => node.rolling === true) !== true) return;
    if (hasMeshJump(fn, superops)) {
      throw new RangeError(
        `rolling fetch invariant: function ${String(fnId)} keeps a MESH_JUMP`,
      );
    }
    if (hasCrossNodeCatch(fn)) {
      throw new RangeError(
        `rolling fetch invariant: function ${String(fnId)} has a cross-node catch`,
      );
    }
    if (fn.rootKey === undefined) {
      throw new RangeError(
        `rolling fetch invariant: function ${String(fnId)} has no root key`,
      );
    }
    for (const edge of fn.chaos ?? []) {
      if (edge.hops.some((hop) => hop.key === undefined)) {
        throw new RangeError(
          `rolling fetch invariant: function ${String(fnId)} has an unkeyed hop`,
        );
      }
    }
  });
}
