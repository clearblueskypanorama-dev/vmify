import type { MeshFunctionGraph, MeshEdge, RegionNode } from '../../graph/types.js';
import { planDomainEncoding, type DomainNodePlan } from '../../graph/loop-domain.js';
import {
  applyChaosPatches,
  chooseChaosSequence,
  planChaosEdges,
  resolveChaosSequence,
  type EntangleCandidate,
} from '../../mesh/chaos.js';
import { decodeCodecKey, encodeCodecKey } from '../../mesh/edge-codec.js';
import { chaosEngineFor } from '../../runtime/chaos/registry.js';
import { collectChaosEngineIds, emitChaosSupport } from '../../runtime/codegen/chaos.js';
import { HELPER_IMUL32 } from '../../codec/runtime-helpers.js';
import type {
  ChaosEngineId,
  EdgeTailOp,
  HijackedEdgeOp,
  VmNodeCode,
} from '../../runtime/types.js';
import type { ConstantValue } from '../../ir/types.js';
import type { FeaturePlugin } from '../../pipeline/types.js';

/**
 * Chaos Canopy feature plugin (`V2-4d-1`, `V2-7.3`).
 *
 * The graph stage assigns one deterministic engine sequence per routing edge.
 * When the last hop supports entanglement, the cold boundary's trailing Int32
 * ops move from the node block into `hijackedOps` *before* assembly, so every
 * node is compiled exactly once.
 *
 * The artifact stage synthesizes hop programs from the confirmed target offsets
 * and slot layouts, rewrites `MESH_JUMP` to `CHAOS_JUMP`, and drops plaintext
 * `π` from non-entry nodes because the final hop already writes the target
 * layout.
 */

export const CHAOS_ASSIGNMENTS_METADATA = 'register.chaos.assignments';
export const CHAOS_FALLBACK_METADATA = 'register.chaos.needsFallback';

export interface ChaosAssignmentRecord {
  readonly fnId: number;
  readonly edgeKey: string;
  readonly blockId: number;
  readonly engines: readonly ChaosEngineId[];
  /** True when the artifact stage serialized the cold-boundary ops into engine 4. */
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
  /** Cold-boundary entanglement pass (`V2-5b`). */
  readonly boundaryEntanglement?: boolean;
  /** Emit the 2-lane chaos key output (`V2-8c`). */
  readonly rollingFetch?: boolean;
  /** Encode eligible hot-node slots at the chaos boundaries (`V2-8d`). */
  readonly hotLoopDomainEncode?: boolean;
}

const HIJACK_OPS: ReadonlySet<string> = new Set(['ADD_I32', 'SUB_I32', 'BIT_XOR']);

function inTryRange(node: RegionNode, blockId: number): boolean {
  for (const entry of node.exceptions) {
    if (blockId >= entry.tryStartBlock && blockId <= entry.tryEndBlock) return true;
  }
  return false;
}

interface GraphCandidate {
  readonly candidate: EntangleCandidate;
  readonly edgeKey: string;
  readonly targetNode: number;
}

function candidateForBlock(
  fn: MeshFunctionGraph,
  node: RegionNode,
  localBlockId: number,
): GraphCandidate | null {
  const block = node.blocks[localBlockId];
  const blockId = node.sourceBlockIds[localBlockId];
  if (block === undefined || blockId === undefined) return null;
  if (block.loopDepth !== 0 || block.isHotLoop) return null;
  if (inTryRange(node, blockId)) return null;

  const terminator = block.terminator;
  if (terminator.op !== 'JMP' && terminator.op !== 'MESH_JUMP') return null;
  const targetNode = fn.nodes.findIndex((entry) =>
    entry.sourceBlockIds.includes(terminator.targetBlock),
  );
  if (targetNode < 0 || targetNode === node.id) return null;

  const selected: { readonly index: number; readonly op: HijackedEdgeOp }[] = [];
  for (let offset = 0; offset < 2; offset++) {
    const index = block.ops.length - 1 - offset;
    const op = block.ops[index];
    if (op === undefined || !HIJACK_OPS.has(op.op)) break;
    if (op.op !== 'ADD_I32' && op.op !== 'SUB_I32' && op.op !== 'BIT_XOR') break;
    selected.push({
      index,
      op: { op: op.op, dst: op.dst, a: op.a, b: op.b },
    });
  }
  if (selected.length === 0) return null;
  selected.reverse();
  return {
    candidate: {
      blockId,
      opIndices: selected.map((entry) => entry.index),
      ops: selected.map((entry) => entry.op),
    },
    edgeKey: `${String(fn.fnId)}:${String(node.id)}:g${String(blockId)}`,
    targetNode,
  };
}

function stripLayout(node: VmNodeCode): VmNodeCode {
  if (node.permutation === undefined) return node;
  const { permutation: _omitted, ...rest } = node;
  return rest;
}

interface FunctionDomainPlan {
  readonly nodes: ReadonlyMap<number, DomainNodePlan>;
  readonly addedConstants: readonly ConstantValue[];
}

function chaosEdgeKey(fn: MeshFunctionGraph, edge: MeshEdge): string | undefined {
  const global = fn.nodes[edge.fromNode]?.sourceBlockIds[edge.fromLocalBlock];
  return global === undefined
    ? undefined
    : `${String(fn.fnId)}:${String(edge.fromNode)}:g${String(global)}`;
}

function edgeTargetGlobalBlock(
  fn: MeshFunctionGraph,
  edge: MeshEdge,
): number | undefined {
  return fn.nodes[edge.toNode]?.sourceBlockIds[edge.toLocalBlock];
}

function planFunctionDomains(
  fn: MeshFunctionGraph,
  options: ChaosCanopyOptions,
  constants: readonly ConstantValue[],
  forcedEdgeEngines: Map<string, readonly ChaosEngineId[]>,
): FunctionDomainPlan | null {
  const sequence = resolveChaosSequence([4], fn.localCount, options.engines, options.plans);
  if (sequence === null) return null;
  let workingConstants = constants;
  const addedConstants: ConstantValue[] = [];
  const nodes = new Map<number, DomainNodePlan>();
  for (const node of fn.nodes) {
    if (!node.isHot || node.id === 0 || node.exceptions.length > 0) continue;
    const plan = planDomainEncoding(fn, node, { seed: options.seed, constants: workingConstants });
    if (plan === null) continue;
    let edgeMissing = false;
    const forcedKeys: string[] = [];
    for (const edge of fn.edges) {
      if (edge.toNode === node.id) {
        const targetBlock = edgeTargetGlobalBlock(fn, edge);
        if (targetBlock === undefined) {
          edgeMissing = true;
          break;
        }
        if (!plan.encodeByBlock.has(targetBlock)) continue;
        const key = chaosEdgeKey(fn, edge);
        if (key === undefined) {
          edgeMissing = true;
          break;
        }
        forcedKeys.push(key);
      }
      if (edge.fromNode === node.id) {
        const targetBlock = edgeTargetGlobalBlock(fn, edge);
        if (targetBlock === undefined) {
          edgeMissing = true;
          break;
        }
        const key = `${String(edge.toNode)}:${String(targetBlock)}`;
        if (!plan.decodeByEdge.has(key)) continue;
        const edgeKey = chaosEdgeKey(fn, edge);
        if (edgeKey === undefined) {
          edgeMissing = true;
          break;
        }
        forcedKeys.push(edgeKey);
      }
    }
    if (edgeMissing) continue;
    for (const key of forcedKeys) forcedEdgeEngines.set(key, sequence);
    nodes.set(node.id, plan);
    if (plan.addedConstants.length > 0) {
      addedConstants.push(...plan.addedConstants);
      workingConstants = [...workingConstants, ...plan.addedConstants];
    }
  }
  return nodes.size === 0 ? null : { nodes, addedConstants };
}

export function chaosCanopyPlugin(options: ChaosCanopyOptions): FeaturePlugin<ChaosCanopyOptions> {
  const candidatesByFunction = new Map<number, ReadonlyMap<number, EntangleCandidate>>();
  const forcedEdgeEngines = new Map<string, readonly ChaosEngineId[]>();
  const codecsByFunction = new Map<
    number,
    {
      readonly encode: ReadonlyMap<string, readonly EdgeTailOp[]>;
      readonly decode: ReadonlyMap<string, readonly EdgeTailOp[]>;
    }
  >();

  return {
    id: 'chaos-canopy',
    transformGraph(graph) {
      candidatesByFunction.clear();
      forcedEdgeEngines.clear();
      codecsByFunction.clear();
      if (options.boundaryEntanglement !== true) return graph;

      let workingConstants = graph.constants;
      const functions = graph.functions.map((fn) => {
        if (fn.nodes.length <= 1) return fn;
        const domain =
          options.hotLoopDomainEncode === true
            ? planFunctionDomains(fn, options, workingConstants, forcedEdgeEngines)
            : null;
        if (domain !== null) workingConstants = [...workingConstants, ...domain.addedConstants];
        const encodedNodes = new Set(domain === null ? [] : domain.nodes.keys());
        const encodeCodecs = new Map<string, readonly EdgeTailOp[]>();
        const decodeCodecs = new Map<string, readonly EdgeTailOp[]>();
        if (domain !== null) {
          for (const [nodeId, plan] of domain.nodes) {
            for (const [block, ops] of plan.encodeByBlock) {
              encodeCodecs.set(encodeCodecKey(fn.fnId, nodeId, block), ops);
            }
            for (const [key, ops] of plan.decodeByEdge) {
              const [targetNode, targetBlock] = key.split(':').map(Number);
              decodeCodecs.set(
                decodeCodecKey(fn.fnId, nodeId, targetNode!, targetBlock!),
                ops,
              );
            }
          }
          codecsByFunction.set(fn.fnId, { encode: encodeCodecs, decode: decodeCodecs });
        }

        const candidates = new Map<number, EntangleCandidate>();
        let changed = domain !== null;

        const nodes = fn.nodes.map((node) => {
          const current = domain?.nodes.get(node.id)?.node ?? node;
          if (current.blocks.length === 0) return current;
          let nodeChanged = false;
          const blocks = current.blocks.map((block, local) => {
            const found = candidateForBlock(fn, current, local);
            if (found === null) return block;
            if (encodedNodes.has(fn.nodes[found.targetNode]?.id ?? -1)) return block;
            const sequence = chooseChaosSequence(
              options.seed,
              found.edgeKey,
              options.maxHops,
              options.engines,
              options.forcedEngines,
            );
            if (sequence === null) return block;
            const resolved = resolveChaosSequence(
              sequence,
              fn.localCount,
              options.engines,
              options.plans,
            );
            if (resolved === null) return block;
            const last = resolved[resolved.length - 1];
            if (
              last === undefined ||
              chaosEngineFor(last)?.capabilities.supportsEntanglement !== true
            ) {
              return block;
            }
            forcedEdgeEngines.set(found.edgeKey, resolved);
            candidates.set(found.candidate.blockId, found.candidate);
            nodeChanged = true;
            return {
              ...block,
              ops: block.ops.filter((_op, index) => !found.candidate.opIndices.includes(index)),
            };
          });
          if (!nodeChanged) return current;
          changed = true;
          return { ...current, blocks };
        });

        if (!changed) return fn;
        if (candidates.size > 0) candidatesByFunction.set(fn.fnId, candidates);
        return { ...fn, nodes };
      });

      return { ...graph, constants: workingConstants, functions };
    },
    createRuntimeHooks(_options, artifact) {
      const program = artifact.program;
      if (program === undefined) return {};
      const engines = collectChaosEngineIds(program);
      if (engines.length === 0) return {};
      return {
        emitRawRuntimeSupport: (ctx) => {
          const withKey = options.rollingFetch === true;
          const needsImul = withKey || options.hotLoopDomainEncode === true;
          const imul = needsImul ? ctx.symbolName(ctx.useHelper(HELPER_IMUL32)) : undefined;
          return emitChaosSupport(engines, {
            seed: options.seed,
            ...(options.plans === undefined ? {} : { plans: options.plans }),
            ...(withKey ? { withKey: true } : {}),
            ...(imul === undefined ? {} : { imul }),
          });
        },
      };
    },
    transformArtifact(artifact, _options, ctx) {
      const program = artifact.program;
      if (program === undefined) return artifact;
      const assignments: ChaosAssignmentRecord[] = [];
      const failedFunctions = new Set<number>();
      const functions = program.functions.map((fn, fnId) => {
        if (fn.nodes === undefined || fn.nodes.length === 0) return fn;
        const graphFn = ctx.module.functions[fnId];
        const blockIds = graphFn?.nodes.map((node) => node.sourceBlockIds);
        const candidates = candidatesByFunction.get(fnId);
        const codecs = codecsByFunction.get(fnId);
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
          ...(codecs === undefined ? {} : { codecOps: codecs }),
          ...(forcedEdgeEngines.size === 0 ? {} : { forcedEdgeEngines }),
          attachHijacks: true,
        });
        if (plan === null) {
          if (candidates !== undefined || codecs !== undefined) failedFunctions.add(fnId);
          return fn;
        }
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
        const nodes = patched.map((node, index) => (index === 0 ? node : stripLayout(node)));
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
      if (failedFunctions.size > 0) metadata.set(CHAOS_FALLBACK_METADATA, true);
      return { ...artifact, program: { ...program, functions }, metadata };
    },
  };
}
