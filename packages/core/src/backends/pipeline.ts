import type { FunctionIR, ModuleIR } from '../ir/types.js';
import {
  applyChaosPatches,
  planChaosEdges,
  type ChaosEdgeAssignment,
} from '../mesh/chaos.js';
import type { EntangleCandidate } from '../mesh/entangle.js';
import {
  type DynamicSuperopSite,
  type DynamicSuperopSites,
  type DynamicSuperopSpec,
} from '../isa/dynamic-superops.js';
import { deriveSubSeed } from '../mutation/seed.js';
import { collectFixedSlots, makePermutation, permuteCode } from '../mesh/permute.js';
import { Op } from '../isa/spec.js';
import type { MeshNodeView } from '../mesh/types.js';
import { Assembler, type AssembledCode } from '../runtime/encode.js';
import { computeDigestChain } from '../runtime/integrity.js';
import type {
  ChaosEngineId,
  HijackedEdgeOp,
  VmChaosEdge,
  VmFunction,
  VmHandler,
  VmNodeCode,
} from '../runtime/types.js';
import {
  emitBlocks,
  emitMeshTerminator,
  labelFor,
  UnsupportedIrError,
} from './emit-blocks.js';
import { countSlotReads } from './superops.js';

/**
 * Node-level transformations applied after assembly. `fast` leaves all of them
 * off; `balanced`/`hardened` turn them on from the resolved `MeshProfile`.
 */
export interface MeshSynthesisOptions {
  /** Assign each node an archetype engine id. */
  engines?: boolean;
  /** Apply a node-local slot permutation (`π_k`) to code operands. */
  pi?: boolean;
  /** Emit the `INV-C1` digest chain. */
  integrity?: boolean;
  /** Replace cross-node `MESH_JUMP` sites with `CHAOS_JUMP` edges (`M2.3`). */
  chaos?: boolean;
  /** Maximum hops per chaos edge: 1 for `balanced`, 3 for `hardened`. */
  chaosMaxHops?: 1 | 3;
  /** Enabled chaos engine pool; omit to keep the legacy 0..2 policy. */
  chaosEngines?: readonly ChaosEngineId[];
  /** Test hook: force an exact engine sequence instead of the seeded policy. */
  chaosPlan?: readonly ChaosEngineId[];
  /** Per-engine chaos build plans (`M3.2b`); engine 4 requires one. */
  chaosPlans?: ReadonlyMap<number, unknown>;
  /** Enable cold-boundary op hijacking (`M3.2c`, hardened only). */
  boundaryEntanglement?: boolean;
  /** Cold-boundary hijack candidates keyed by original block id (`M3.2c`). */
  hijackCandidates?: ReadonlyMap<number, EntangleCandidate>;
  /** Pass A engine sequences replayed by pass B, keyed by `edgeKey`. */
  forcedEdgeEngines?: ReadonlyMap<string, readonly ChaosEngineId[]>;
  /** Pass B reuses pass A's `π_k` so layouts cannot drift (`M3.2c`). */
  forcedLayouts?: readonly (readonly number[] | undefined)[];
  /** Pass B only: serialize hijacked ops into engine 4 `prog`. */
  attachHijacks?: boolean;
  /** Fused handler table shared by pass A and pass B (`M3.3a`). */
  dynamicSuperopSpecs?: readonly DynamicSuperopSpec[];
  /** Fused sites for this function, keyed by block id in original op indices. */
  dynamicSites?: DynamicSuperopSites;
  /** Pass B: original op indices removed by `removeOps`, keyed by block id. */
  dynamicRemoved?: ReadonlyMap<number, ReadonlySet<number>>;
  /** Cached slot reads from dynamic mining, reused by node assembly. */
  dynamicReads?: ReadonlyMap<number, number>;
  /** Test hook: skip pass B and keep the atomic pass-A result. */
  meshDisablePassB?: boolean;
  /** Per-function chaos byte budget; exceeding it collapses hops, then chaos. */
  chaosBudgetBytes?: number;
  /** Normalized 32-bit seed for permutations and digests. */
  seed?: number;
}

/** One pass-A edge that Stage 3b must re-assemble (M3.2c). */
export interface MeshEdgeCommit {
  /** `(fnId, sourceNode, sourceBlockId)` identity carried across passes. */
  readonly edgeKey: string;
  readonly engine: ChaosEngineId;
  readonly engines?: readonly ChaosEngineId[];
  readonly removeOps: readonly MeshRemovedOp[];
}

export interface MeshRemovedOp {
  readonly blockId: number;
  readonly opIndex: number;
  readonly op: HijackedEdgeOp['op'];
}

export interface MeshEdgeCapture {
  readonly assignments: readonly ChaosEdgeAssignment[];
  readonly commits: readonly MeshEdgeCommit[];
  readonly layouts: readonly (readonly number[] | undefined)[];
}

/**
 * Pass-A capture used by `compileMeshModule`'s two-pass re-assembly (`M3.2c`).
 * A capture is synchronous and never mutates nodes.
 */
export interface MeshPipelineHooks {
  readonly onEdgePlan?: (result: MeshEdgeCapture) => void;
}

interface PassA {
  readonly assembled: readonly AssembledCode[];
  readonly nodes: readonly VmNodeCode[];
}

interface PiResult {
  readonly nodes: readonly VmNodeCode[];
  readonly layouts: readonly (readonly number[] | undefined)[];
}

interface EdgeResult {
  readonly nodes: readonly VmNodeCode[];
  readonly chaos: readonly VmChaosEdge[] | undefined;
  readonly commits: readonly MeshEdgeCommit[];
  readonly assignments: readonly ChaosEdgeAssignment[];
}

/**
 * Four fixed stages plus the 3b re-assembly slot (`docs/IR.md` §4.16):
 * `NodePass (pass A)` → `π_k` → engines → `EdgePass` → `FinalizePass`.
 *
 * Stage 1 (`IRPass`) runs in `compileMeshModule`, before node views are built.
 * The stage split is intentionally logic-preserving: it must not change the
 * bytes of any existing preset.
 */
export function compileMeshFunction(
  module: ModuleIR,
  fn: FunctionIR,
  views: readonly MeshNodeView[],
  enabledSuperops: ReadonlySet<string>,
  synthesis: MeshSynthesisOptions = {},
  nodeArchetypes?: readonly number[],
  hooks?: MeshPipelineHooks,
): VmFunction {
  if (views.length === 0) throw new Error(`mesh: function ${String(fn.id)} has no nodes`);

  // Stage 2 (NodePass, pass A).
  const passA = assembleNodePass(
    module,
    fn,
    views,
    enabledSuperops,
    synthesis.dynamicSites,
    synthesis.dynamicRemoved,
    synthesis.dynamicReads,
  );

  // Stage 2b: π_k slot permutation.
  const pi: PiResult =
    synthesis.pi === true
      ? applyPiPass(
          passA.nodes,
          fn,
          synthesis.seed ?? 0,
          synthesis.forcedLayouts,
          synthesis.dynamicSuperopSpecs,
        )
      : { nodes: passA.nodes, layouts: passA.nodes.map(() => undefined) };

  // Stage 2c: archetype engine assignment.
  const withEngines =
    synthesis.engines === true && nodeArchetypes !== undefined
      ? pi.nodes.map((node, index) => ({ ...node, engine: nodeArchetypes[index] ?? 0 }))
      : pi.nodes;

  // Stage 3 (EdgePass).
  const edge = applyEdgePass(
    withEngines,
    fn,
    synthesis,
    pi.layouts,
    views.map((view) => view.localToGlobal),
  );
  hooks?.onEdgePlan?.({
    assignments: edge.assignments,
    commits: edge.commits,
    layouts: pi.layouts,
  });

  // Stage 4 (FinalizePass): integrity is the last node-code mutation.
  let nodes = edge.nodes;
  if (synthesis.integrity === true) {
    const digests = computeDigestChain(nodes, edge.chaos);
    nodes = nodes.map((node, index) => ({ ...node, digest: digests[index]! }));
  }

  return finalizeFunction(passA.assembled[0]!, nodes, edge.chaos, fn);
}

function assembleNodePass(
  module: ModuleIR,
  fn: FunctionIR,
  views: readonly MeshNodeView[],
  enabledSuperops: ReadonlySet<string>,
  dynamicSites?: DynamicSuperopSites,
  dynamicRemoved?: ReadonlyMap<number, ReadonlySet<number>>,
  dynamicReads?: ReadonlyMap<number, number>,
): PassA {
  const sites = rebaseSites(dynamicSites, dynamicRemoved);
  const siteMaps: DynamicSuperopSites[] = views.map((view) => {
    const local = new Map<number, readonly DynamicSuperopSite[]>();
    if (sites === undefined) return local;
    view.localToGlobal.forEach((globalId, localId) => {
      const list = globalId >= 0 ? sites.get(globalId) : undefined;
      if (list !== undefined) local.set(localId, list);
    });
    return local;
  });
  verifySites(siteMaps, views);
  const assemblers = views.map(
    () => new Assembler(fn.localCount, fn.totalParams, fn.capturedCells),
  );
  const labelsByNode: Map<number, number>[] = views.map((view, nodeIndex) => {
    const assembler = assemblers[nodeIndex]!;
    const labels = new Map<number, number>();
    for (const block of view.fn.blocks) labels.set(block.id, assembler.label());
    return labels;
  });
  const reads =
    dynamicReads ?? (enabledSuperops.size > 0 ? countSlotReads(fn) : undefined);

  views.forEach((view, nodeIndex) => {
    emitBlocks({
      module,
      fn: view.fn,
      assembler: assemblers[nodeIndex]!,
      labels: labelsByNode[nodeIndex]!,
      reads,
      enabledSuperops,
      ...(siteMaps[nodeIndex]!.size === 0 ? {} : { dynamicSites: siteMaps[nodeIndex] }),
      errorPrefix: 'mesh: ',
      labelFor: (targetId, blockId) =>
        labelFor(labelsByNode[nodeIndex]!, targetId, view.fn, blockId),
      emitTerminator: (terminator, blockId) =>
        emitMeshTerminator(
          assemblers[nodeIndex]!,
          view.fn,
          blockId,
          terminator,
          labelsByNode[nodeIndex]!,
          labelsByNode,
          nodeIndex,
        ),
    });
  });

  const handlersByNode: VmHandler[][] = views.map(() => []);
  views.forEach((view, nodeIndex) => {
    for (const entry of view.fn.exceptions) {
      if (entry.finallyBlock !== null) {
        throw new UnsupportedIrError('END_FINALLY', fn.id, entry.tryStartBlock);
      }
      if (entry.catchBlock === null) {
        throw new Error(
          `mesh: function ${String(fn.id)} exception entry has no catch block`,
        );
      }
      const catchNode = entry.catchNodeId ?? nodeIndex;
      const catchLabel = labelsByNode[catchNode]?.get(entry.catchBlock);
      if (catchLabel === undefined) {
        throw new Error(
          `mesh: function ${String(fn.id)} catch block ${String(entry.catchBlock)} is missing from node ${String(catchNode)}`,
        );
      }
      const catchOffset = assemblers[catchNode]!.offsetOf(catchLabel);
      if (catchOffset === undefined) {
        throw new Error(`mesh: function ${String(fn.id)} catch block was never placed`);
      }
      const handler: VmHandler =
        catchNode === nodeIndex
          ? {
              tryStart: entry.tryStartBlock,
              tryEnd: entry.tryEndBlock,
              catchOffset,
              catchSlot: entry.catchSlot,
            }
          : {
              tryStart: entry.tryStartBlock,
              tryEnd: entry.tryEndBlock,
              catchOffset,
              catchSlot: entry.catchSlot,
              catchNode,
            };
      handlersByNode[nodeIndex]!.push(handler);
    }
  });

  assemblers.forEach((assembler) => {
    assembler.resolveMeshTargets((node, label) => assemblers[node]?.offsetOf(label));
  });
  const assembled = assemblers.map((assembler) => assembler.finish());
  const nodes: VmNodeCode[] = assembled.map((code, nodeIndex) => ({
    nodeId: nodeIndex,
    code: code.code,
    consts: code.consts,
    blocks: views[nodeIndex]!.fn.blocks.map((block) => ({
      id: block.id,
      offset: assemblers[nodeIndex]!.offsetOf(labelsByNode[nodeIndex]!.get(block.id)!) ?? 0,
    })),
    handlers: handlersByNode[nodeIndex]!,
  }));

  return { assembled, nodes };
}

function applyPiPass(
  nodes: readonly VmNodeCode[],
  fn: FunctionIR,
  seed: number,
  forcedLayouts?: readonly (readonly number[] | undefined)[],
  superops?: readonly DynamicSuperopSpec[],
): PiResult {
  const fixed = collectFixedSlots(
    nodes.map((node) => node.code),
    fn.localCount,
    superops,
  );
  const permutations: readonly (readonly number[] | undefined)[] =
    forcedLayouts ??
    nodes.map((_, index) =>
      makePermutation(
        fn.localCount,
        fixed,
        deriveSubSeed(seed, `pi:${String(fn.id)}:${String(index)}`),
      ),
    );
  if (permutations.length !== nodes.length) {
    throw new RangeError(
      `mesh: function ${String(fn.id)} forced π has ${String(permutations.length)} entries for ${String(nodes.length)} nodes`,
    );
  }
  const permuted = nodes.map((node, index) => {
    const permutation = permutations[index];
    if (permutation === undefined) {
      throw new RangeError(
        `mesh: function ${String(fn.id)} forced π is missing node ${String(index)}`,
      );
    }
    return {
      ...node,
      code: permuteCode(node.code, permutation, superops),
      permutation,
      handlers: node.handlers.map((handler) => {
        if (handler.catchSlot === null) return handler;
        // The catch block reads the slot in its own node's layout.
        const target = handler.catchNode ?? index;
        const physical = permutations[target]?.[handler.catchSlot] ?? handler.catchSlot;
        return { ...handler, catchSlot: physical };
      }),
    };
  });
  return { nodes: permuted, layouts: permutations };
}
function applyEdgePass(
  nodes: readonly VmNodeCode[],
  fn: FunctionIR,
  synthesis: MeshSynthesisOptions,
  layouts: readonly (readonly number[] | undefined)[],
  blockIds: readonly (readonly number[])[],
): EdgeResult {
  const crossCatch = nodes.some((node) =>
    node.handlers.some((handler) => handler.catchNode !== undefined),
  );
  if (synthesis.chaos !== true || crossCatch) {
    return { nodes, chaos: undefined, commits: [], assignments: [] };
  }

  const plan = planChaosEdges(nodes, {
    seed: synthesis.seed ?? 0,
    functionId: fn.id,
    slotCount: fn.localCount,
    maxHops: synthesis.chaosMaxHops ?? 1,
    layouts,
    blockIds,
    ...(synthesis.chaosEngines !== undefined
      ? { enabledEngines: synthesis.chaosEngines }
      : {}),
    ...(synthesis.chaosPlan !== undefined ? { forcedEngines: synthesis.chaosPlan } : {}),
    ...(synthesis.hijackCandidates !== undefined
      ? { hijackCandidates: synthesis.hijackCandidates }
      : {}),
    ...(synthesis.forcedEdgeEngines !== undefined
      ? { forcedEdgeEngines: synthesis.forcedEdgeEngines }
      : {}),
    ...(synthesis.attachHijacks === true ? { attachHijacks: true } : {}),
    ...(synthesis.chaosPlans !== undefined ? { plans: synthesis.chaosPlans } : {}),
    ...(synthesis.dynamicSuperopSpecs !== undefined
      ? { superops: synthesis.dynamicSuperopSpecs }
      : {}),
    ...(synthesis.chaosBudgetBytes !== undefined
      ? { budgetBytes: synthesis.chaosBudgetBytes }
      : {}),
  });
  if (plan === null) {
    return { nodes, chaos: undefined, commits: [], assignments: [] };
  }

  const patched = applyChaosPatches(nodes, plan.patches);
  // Non-entry nodes never need their plaintext π at runtime: the final hop
  // leaves slots in the target layout already.
  const stripped = patched.map((node, index) => {
    if (index === 0 || node.permutation === undefined) return node;
    const { permutation: _omitted, ...rest } = node;
    return rest;
  });
  const commits: MeshEdgeCommit[] = plan.assignments
    .filter(
      (assignment) =>
        assignment.removeOps !== undefined &&
        assignment.hijackedOps !== undefined &&
        assignment.engines[assignment.engines.length - 1] === 4,
    )
    .map((assignment) => ({
      edgeKey: assignment.edgeKey,
      engine: 4,
      engines: assignment.engines,
      removeOps: assignment.removeOps!,
    }));
  return {
    nodes: stripped,
    chaos: plan.edges,
    commits,
    assignments: plan.assignments,
  };
}

function rebaseSites(
  sites: DynamicSuperopSites | undefined,
  removed: ReadonlyMap<number, ReadonlySet<number>> | undefined,
): DynamicSuperopSites | undefined {
  if (sites === undefined || removed === undefined) return sites;
  const rebased = new Map<number, DynamicSuperopSite[]>();
  for (const [blockId, list] of sites) {
    const gone = removed.get(blockId);
    const next: DynamicSuperopSite[] = [];
    for (const site of list) {
      let shift = 0;
      if (gone !== undefined) {
        for (const index of gone) {
          if (index < site.start) shift++;
          else if (index < site.start + site.length) {
            throw new Error(
              `mesh: dynamic superop site in block ${String(blockId)} overlaps a removed op`,
            );
          }
        }
      }
      next.push({ ...site, start: site.start - shift });
    }
    rebased.set(blockId, next);
  }
  return rebased;
}

/** Pass B must see the same op chain at every rebased site. */
function verifySites(
  siteMaps: readonly DynamicSuperopSites[],
  views: readonly MeshNodeView[],
): void {
  siteMaps.forEach((sites, nodeIndex) => {
    const view = views[nodeIndex];
    if (view === undefined || sites.size === 0) return;
    for (const block of view.fn.blocks) {
      const list = sites.get(block.id);
      if (list === undefined) continue;
      for (const site of list) {
        if (site.start + site.length > block.ops.length) {
          throw new Error(
            `mesh: dynamic superop site in block ${String(block.id)} exceeds the block`,
          );
        }
        for (let offset = 0; offset < site.length; offset++) {
          const op = block.ops[site.start + offset]!;
          if (Op[op.op as keyof typeof Op] !== site.spec.steps[offset]!.op) {
            throw new Error(
              `mesh: dynamic superop site in block ${String(block.id)} no longer matches its chain`,
            );
          }
        }
      }
    }
  });
}

function finalizeFunction(
  base: AssembledCode,
  nodes: readonly VmNodeCode[],
  chaos: readonly VmChaosEdge[] | undefined,
  fn: FunctionIR,
): VmFunction {
  const entry = nodes[0]!;
  return {
    ...base,
    code: entry.code,
    consts: entry.consts,
    blocks: entry.blocks,
    handlers: entry.handlers,
    nodes,
    isAsync: fn.isAsync,
    isArrow: fn.isArrow,
    ...(chaos === undefined ? {} : { chaos }),
  };
}
