import { applyChaosPatches, planChaosEdges } from '../../mesh/chaos.js';
import type { ChaosEngineId, VmNodeCode } from '../../runtime/types.js';
import type { FeaturePlugin } from '../types.js';

/**
 * Chaos Canopy artifact plugin (`V2-4d-1`).
 *
 * Plans cross-node hops on the compiled mesh and rewrites every accepted
 * `MESH_JUMP` to `CHAOS_JUMP`. Planning is all-or-nothing per function: a failed
 * guard leaves the plain mesh layout untouched. When chaos lands, non-entry
 * nodes lose their plaintext `π` because the final hop already writes slots in
 * the target layout.
 */

export interface ChaosCanopyOptions {
  readonly seed: number;
  readonly maxHops: 1 | 3;
  readonly engines: readonly ChaosEngineId[];
  readonly budgetBytes: number;
  /** Per-engine sidecars; never serialized (`M3.2b`). */
  readonly plans?: ReadonlyMap<number, unknown>;
  /** Test hook: force one engine sequence instead of the seeded policy. */
  readonly forcedEngines?: readonly ChaosEngineId[];
}

function stripLayout(node: VmNodeCode): VmNodeCode {
  if (node.permutation === undefined) return node;
  const { permutation: _omitted, ...rest } = node;
  return rest;
}

export function chaosCanopyPlugin(options: ChaosCanopyOptions): FeaturePlugin<ChaosCanopyOptions> {
  return {
    id: 'chaos-canopy',
    transformArtifact(artifact) {
      const program = artifact.program;
      if (program === undefined) return artifact;
      const functions = program.functions.map((fn, fnId) => {
        if (fn.nodes === undefined || fn.nodes.length === 0) return fn;
        const plan = planChaosEdges(fn.nodes, {
          seed: options.seed,
          functionId: fnId,
          slotCount: fn.slotCount,
          maxHops: options.maxHops,
          layouts: fn.nodes.map((node) => node.permutation),
          enabledEngines: options.engines,
          budgetBytes: options.budgetBytes,
          superops: artifact.superops,
          ...(options.plans === undefined ? {} : { plans: options.plans }),
          ...(options.forcedEngines === undefined
            ? {}
            : { forcedEngines: options.forcedEngines }),
        });
        if (plan === null) return fn;
        const patched = applyChaosPatches(fn.nodes, plan.patches);
        const nodes = patched.map((node, index) =>
          index === 0 ? node : stripLayout(node),
        );
        return {
          ...fn,
          code: nodes[0]!.code,
          consts: nodes[0]!.consts,
          blocks: nodes[0]!.blocks,
          handlers: nodes[0]!.handlers,
          nodes,
          chaos: plan.edges,
        };
      });
      return { ...artifact, program: { ...program, functions } };
    },
  };
}
