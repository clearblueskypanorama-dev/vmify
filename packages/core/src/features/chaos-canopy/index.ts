import { applyChaosPatches, planChaosEdges } from '../../mesh/chaos.js';
import type { EntangleCandidate } from '../../pipeline/entangle.js';
import type { ChaosEngineId, VmNodeCode } from '../../runtime/types.js';
import { collectChaosEngineIds, emitChaosSupport } from '../../runtime/codegen/chaos.js';
import type { FeaturePlugin } from '../../pipeline/types.js';

/**
 * Chaos Canopy artifact plugin (`V2-4d-1`).
 *
 * Plans cross-node hops on the compiled mesh and rewrites every accepted
 * `MESH_JUMP` to `CHAOS_JUMP`. Planning is all-or-nothing per function: a failed
 * guard leaves the plain mesh layout untouched. When chaos lands, non-entry
 * nodes lose their plaintext `π` because the final hop already writes slots in
 * the target layout.
 *
 * `V2-5b` adds the pass-A/pass-B split for cold-boundary entanglement. Pass A
 * records its assignments; the pipeline recompiles without the hijacked ops and
 * runs the plugin again with `attachHijacks` and the forced engine sequences.
 */

export const CHAOS_ASSIGNMENTS_METADATA = 'register.chaos.assignments';

export interface ChaosAssignmentRecord {
  readonly fnId: number;
  readonly edgeKey: string;
  readonly blockId: number;
  readonly engines: readonly ChaosEngineId[];
  /** True when pass B serialized the cold-boundary ops into engine 4. */
  readonly hijacked: boolean;
}

export interface ChaosCanopyOptions {
  readonly seed: number;
  readonly maxHops: 1 | 3;
  readonly engines: readonly ChaosEngineId[];
  readonly budgetBytes: number;
  /** Per-engine sidecars; never serialized (`M3.2b`). */
  readonly plans?: ReadonlyMap<number, unknown>;
  /** Test hook: force one engine sequence instead of the seeded policy. */
  readonly forcedEngines?: readonly ChaosEngineId[];
  /** Pass A: cold-boundary candidates per function. */
  readonly candidates?: ReadonlyMap<number, ReadonlyMap<number, EntangleCandidate>>;
  /** Pass B: replay pass A's engine sequences, keyed by `edgeKey`. */
  readonly forcedEdgeEngines?: ReadonlyMap<string, readonly ChaosEngineId[]>;
  /** Pass B: serialize hijacked ops into the engine 4 `prog`. */
  readonly attachHijacks?: boolean;
}

function stripLayout(node: VmNodeCode): VmNodeCode {
  if (node.permutation === undefined) return node;
  const { permutation: _omitted, ...rest } = node;
  return rest;
}

export function chaosCanopyPlugin(options: ChaosCanopyOptions): FeaturePlugin<ChaosCanopyOptions> {
  return {
    id: 'chaos-canopy',
    createRuntimeHooks(_options, artifact) {
      const program = artifact.program;
      if (program === undefined) return {};
      const engines = collectChaosEngineIds(program);
      if (engines.length === 0) return {};
      return {
        emitRawRuntimeSupport: () =>
          emitChaosSupport(engines, {
            seed: options.seed,
            ...(options.plans === undefined ? {} : { plans: options.plans }),
          }),
      };
    },
    transformArtifact(artifact, _options, ctx) {
      const program = artifact.program;
      if (program === undefined) return artifact;
      const assignments: ChaosAssignmentRecord[] = [];
      const functions = program.functions.map((fn, fnId) => {
        if (fn.nodes === undefined || fn.nodes.length === 0) return fn;
        const graphFn = ctx.module.functions[fnId];
        const blockIds = graphFn?.nodes.map((node) => node.sourceBlockIds);
        const candidates = options.candidates?.get(fnId);
        const plan = planChaosEdges(fn.nodes, {
          seed: options.seed,
          functionId: fnId,
          slotCount: fn.slotCount,
          maxHops: options.maxHops,
          layouts: fn.nodes.map((node) => node.permutation),
          ...(blockIds === undefined ? {} : { blockIds }),
          enabledEngines: options.engines,
          budgetBytes: options.budgetBytes,
          superops: artifact.superops,
          ...(options.plans === undefined ? {} : { plans: options.plans }),
          ...(options.forcedEngines === undefined
            ? {}
            : { forcedEngines: options.forcedEngines }),
          ...(candidates === undefined ? {} : { hijackCandidates: candidates }),
          ...(options.forcedEdgeEngines === undefined
            ? {}
            : { forcedEdgeEngines: options.forcedEdgeEngines }),
          ...(options.attachHijacks === true ? { attachHijacks: true } : {}),
        });
        if (plan === null) return fn;
        for (const assignment of plan.assignments) {
          assignments.push({
            fnId,
            edgeKey: assignment.edgeKey,
            blockId: assignment.blockId,
            engines: assignment.engines,
            hijacked: assignment.hijackedOps !== undefined,
          });
        }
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
      const metadata = new Map(artifact.metadata);
      metadata.set(CHAOS_ASSIGNMENTS_METADATA, assignments);
      return { ...artifact, program: { ...program, functions }, metadata };
    },
  };
}
