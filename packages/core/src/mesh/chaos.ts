import { Op, instructionSize } from '../isa/spec.js';
import type { DynamicSuperopSpec } from '../isa/dynamic-superops.js';
import { createSeededPrng } from '../mutation/prng.js';
import { deriveSubSeed } from '../mutation/seed.js';
import { layoutOrder } from '../runtime/chaos/index.js';
import { chaosEngineFor, nextChaosEngine } from '../runtime/chaos/registry.js';
import type { ChaosEngineId, EdgeTailOp, HijackedEdgeOp, VmChaosEdge, VmNodeCode } from '../runtime/types.js';
import { decodeCodecKey, encodeCodecKey } from './edge-codec.js';
import { makePermutation } from './permute.js';

/**
 * Turns every `MESH_JUMP` site into a `CHAOS_JUMP` edge (`docs/IR.md` §4.12).
 *
 * The planner is all-or-nothing per function: if a hop cannot be synthesized,
 * a guard fails, or the byte budget is exceeded, the caller keeps the plain
 * `MESH_JUMP` layout and every node permutation. That keeps the failure path
 * byte-stable instead of producing a half-chaotic function.
 */

export const DEFAULT_CHAOS_BUDGET_BYTES = 4096;

/** Cold-boundary ops an entanglement-capable final hop absorbs (`V2-5b`). */
export interface EntangleCandidate {
  readonly blockId: number;
  readonly opIndices: readonly number[];
  /** Logical slots; the edge planner maps them through the target `π_B`. */
  readonly ops: readonly HijackedEdgeOp[];
}

export interface ChaosRemovedOp {
  readonly blockId: number;
  readonly opIndex: number;
  readonly op: HijackedEdgeOp['op'];
}

export interface ChaosEdgeAssignment {
  /** `(fnId, sourceNode, originalBlockId)`; stable across pass A/B. */
  readonly edgeKey: string;
  readonly node: number;
  readonly pc: number;
  readonly blockId: number;
  readonly targetNode: number;
  readonly engines: readonly ChaosEngineId[];
  readonly removeOps?: readonly ChaosRemovedOp[];
  readonly hijackedOps?: readonly EdgeTailOp[];
}

export interface ChaosPlannerOptions {
  readonly seed: number;
  readonly functionId: number;
  readonly slotCount: number;
  /** 1 for `balanced`, 3 for `hardened`. */
  readonly maxHops: 1 | 3;
  readonly layouts: readonly (readonly number[] | undefined)[];
  /** Node-local block id to original block id (`-1` for inserted bridges). */
  readonly blockIds?: readonly (readonly number[])[];
  /** Enabled engine pool; omit to keep the legacy 0..2 policy. */
  readonly enabledEngines?: readonly ChaosEngineId[];
  /** Test hook: force one engine sequence instead of the seeded policy. */
  readonly forcedEngines?: readonly ChaosEngineId[];
  /** Pass A engine sequences replayed by pass B, keyed by `edgeKey`. */
  readonly forcedEdgeEngines?: ReadonlyMap<string, readonly ChaosEngineId[]>;
  /** Cold-boundary candidates keyed by original block id (`M3.2c`). */
  readonly hijackCandidates?: ReadonlyMap<number, EntangleCandidate>;
  /** Pass B only: serialize the hijacked ops into engine 4 `prog`. */
  readonly attachHijacks?: boolean;
  /** Per-engine build plans (`M3.2b`); engines without one are skipped. */
  readonly plans?: ReadonlyMap<number, unknown>;
  /** Fused handler table (`M3.3a`), needed to scan physical code sizes. */
  readonly superops?: readonly DynamicSuperopSpec[];
  /** Domain codecs keyed by `edge-codec` keys (`V2-8d`). */
  readonly codecOps?: {
    readonly encode: ReadonlyMap<string, readonly EdgeTailOp[]>;
    readonly decode: ReadonlyMap<string, readonly EdgeTailOp[]>;
  };
  readonly budgetBytes?: number;
}

export interface ChaosPatch {
  readonly node: number;
  readonly pc: number;
  readonly edgeId: number;
  readonly salt16: number;
}

export interface ChaosPlan {
  readonly edges: readonly VmChaosEdge[];
  readonly patches: readonly ChaosPatch[];
  readonly bytes: number;
  readonly assignments: readonly ChaosEdgeAssignment[];
}

interface ChaosSite {
  readonly node: number;
  readonly pc: number;
  readonly blockId: number;
  readonly globalBlockId: number;
  readonly edgeKey: string;
  readonly targetNode: number;
  readonly targetPc: number;
  readonly targetGlobalBlockId: number;
}

function blockAt(node: VmNodeCode, pc: number): number {
  let blockId = 0;
  for (const block of node.blocks) {
    if (block.offset > pc) break;
    blockId = block.id;
  }
  return blockId;
}

function blockIndexAt(node: VmNodeCode, pc: number): number {
  let index = 0;
  for (let i = 0; i < node.blocks.length; i++) {
    if (node.blocks[i]!.offset > pc) break;
    index = i;
  }
  return index;
}

function collectSites(
  nodes: readonly VmNodeCode[],
  functionId: number,
  blockIds: readonly (readonly number[])[] | undefined,
  superops?: readonly DynamicSuperopSpec[],
): ChaosSite[] | null {
  if (nodes.length === 0 || nodes.length > 0xffff) return null;
  const sites: ChaosSite[] = [];
  for (let nodeIndex = 0; nodeIndex < nodes.length; nodeIndex++) {
    const node = nodes[nodeIndex]!;
    if (node.code.length === 0 || node.code.length > 0xffff) return null;
    const code = node.code;
    let pc = 0;
    while (pc < code.length) {
      const op = code[pc]!;
      if (op === Op.MESH_JUMP) {
        const blockId = blockAt(node, pc);
        const globalBlockId = blockIds?.[nodeIndex]?.[blockId] ?? -1;
        const targetNode = code[pc + 1]!;
        const targetPc = code[pc + 2]!;
        const target = nodes[targetNode];
        const targetGlobalBlockId =
          target === undefined || blockIds === undefined
            ? -1
            : (blockIds[targetNode]?.[blockIndexAt(target, targetPc)] ?? -1);
        sites.push({
          node: nodeIndex,
          pc,
          blockId,
          globalBlockId,
          edgeKey: `${String(functionId)}:${String(nodeIndex)}:${globalBlockId >= 0 ? `g${String(globalBlockId)}` : `l${String(blockId)}`}`,
          targetNode,
          targetPc,
          targetGlobalBlockId,
        });
      }
      pc += instructionSize(op, superops);
    }
  }
  return sites;
}

function pickLegacyFirstEngine(prng: ReturnType<typeof createSeededPrng>): ChaosEngineId {
  return prng.nextInt(10) < 7 ? 0 : 1;
}

function pickLegacyMiddleEngine(prng: ReturnType<typeof createSeededPrng>): ChaosEngineId {
  const roll = prng.nextInt(12);
  return roll < 4 ? 0 : roll < 8 ? 1 : 2;
}

/** Uniform seeded pick from the enabled pool, filtered by hop capability. */
function pickPooledEngine(
  prng: ReturnType<typeof createSeededPrng>,
  enabled: readonly ChaosEngineId[],
  first: boolean,
): ChaosEngineId | null {
  const candidates = enabled.filter((engine) => {
    const plugin = chaosEngineFor(engine);
    if (plugin === undefined) return false;
    return first ? plugin.capabilities.allowFirstHop : plugin.capabilities.allowMultiHop;
  });
  if (candidates.length === 0) return null;
  return candidates[prng.nextInt(candidates.length)]!;
}

function resolveEngine(
  engine: ChaosEngineId,
  slotCount: number,
  enabled: readonly ChaosEngineId[] | undefined,
  plans: ReadonlyMap<number, unknown> | undefined,
): ChaosEngineId | undefined {
  let current: ChaosEngineId | undefined = engine;
  while (current !== undefined) {
    const plugin = chaosEngineFor(current);
    if (
      plugin !== undefined &&
      (enabled === undefined || enabled.includes(current)) &&
      plugin.supports(slotCount) &&
      (plugin.createBuildPlan === undefined || plans?.get(current) !== undefined)
    ) {
      return current;
    }
    current = nextChaosEngine(current);
  }
  return undefined;
}

/**
 * Seeded engine sequence for one routing site (`V2-7.3`). Both the graph stage
 * and the artifact stage call this with the same `edgeKey`, so a hijack decision
 * made before assembly matches the hops emitted afterwards.
 */
export function chooseChaosSequence(
  seed: number,
  edgeKey: string,
  maxHops: 1 | 3,
  enabledEngines?: readonly ChaosEngineId[],
  forcedEngines?: readonly ChaosEngineId[],
): ChaosEngineId[] | null {
  if (forcedEngines !== undefined) return [...forcedEngines];
  const prng = createSeededPrng(deriveSubSeed(seed, `chaos-hops:${edgeKey}`));
  const hopCount = maxHops === 1 ? 1 : 1 + prng.nextInt(maxHops);
  if (enabledEngines === undefined) {
    const engines: ChaosEngineId[] = [pickLegacyFirstEngine(prng)];
    for (let hop = 1; hop < hopCount; hop++) {
      engines.push(hop === hopCount - 1 ? 2 : pickLegacyMiddleEngine(prng));
    }
    return engines;
  }
  const engines: ChaosEngineId[] = [];
  for (let hop = 0; hop < hopCount; hop++) {
    const picked = pickPooledEngine(prng, enabledEngines, hop === 0);
    if (picked === null) return null;
    engines.push(picked);
  }
  return engines;
}

/** Resolves fallback links and per-engine plan requirements for a sequence. */
export function resolveChaosSequence(
  sequence: readonly ChaosEngineId[],
  slotCount: number,
  enabledEngines: readonly ChaosEngineId[] | undefined,
  plans: ReadonlyMap<number, unknown> | undefined,
): ChaosEngineId[] | null {
  const resolved: ChaosEngineId[] = [];
  for (const engine of sequence) {
    const next = resolveEngine(engine, slotCount, enabledEngines, plans);
    if (next === undefined) return null;
    resolved.push(next);
  }
  return resolved;
}

function engineSequence(options: ChaosPlannerOptions, edgeKey: string): ChaosEngineId[] | null {
  const forced = options.forcedEdgeEngines?.get(edgeKey);
  if (forced !== undefined) return [...forced];
  return chooseChaosSequence(
    options.seed,
    edgeKey,
    options.maxHops,
    options.enabledEngines,
    options.forcedEngines,
  );
}

function resolveHijackOps(
  ops: readonly EdgeTailOp[],
  layout: readonly number[] | undefined,
): EdgeTailOp[] {
  if (layout === undefined) return ops.map((op) => ({ ...op }));
  return ops.map((op) => {
    if (op.op === 'AFFINE32') {
      return { ...op, dst: layout[op.dst] ?? op.dst, a: layout[op.a] ?? op.a };
    }
    if (op.op === 'XOR_MASK') {
      return { ...op, dst: layout[op.dst] ?? op.dst, a: layout[op.a] ?? op.a };
    }
    return {
      op: op.op,
      dst: layout[op.dst] ?? op.dst,
      a: layout[op.a] ?? op.a,
      b: layout[op.b] ?? op.b,
    };
  });
}

function buildPlan(
  sites: readonly ChaosSite[],
  options: ChaosPlannerOptions,
): ChaosPlan | null {
  if (options.enabledEngines !== undefined && options.enabledEngines.length === 0) {
    return null;
  }
  const budget = options.budgetBytes ?? DEFAULT_CHAOS_BUDGET_BYTES;
  const edges: VmChaosEdge[] = [];
  const patches: ChaosPatch[] = [];
  const assignments: ChaosEdgeAssignment[] = [];
  let bytes = 0;

  for (let edgeId = 0; edgeId < sites.length; edgeId++) {
    const site = sites[edgeId]!;
    const salt16 = deriveSubSeed(
      options.seed,
      `chaos-salt:${String(options.functionId)}:${String(edgeId)}`,
    ) & 0xffff;
    const hops = [];
    const resolvedEngines: ChaosEngineId[] = [];
    let salt = salt16 >>> 0;
    let from = options.layouts[site.node];
    const targetOut32 = ((site.targetNode << 16) | site.targetPc) >>> 0;

    const candidate =
      site.globalBlockId >= 0 ? options.hijackCandidates?.get(site.globalBlockId) : undefined;
    const encodeCodecs =
      site.targetGlobalBlockId >= 0
        ? (options.codecOps?.encode.get(
            encodeCodecKey(options.functionId, site.targetNode, site.targetGlobalBlockId),
          ) ?? [])
        : [];
    const decodeCodecs =
      site.targetGlobalBlockId >= 0
        ? (options.codecOps?.decode.get(
            decodeCodecKey(
              options.functionId,
              site.node,
              site.targetNode,
              site.targetGlobalBlockId,
            ),
          ) ?? [])
        : [];
    const codecs = resolveHijackOps(
      [...decodeCodecs, ...encodeCodecs],
      options.layouts[site.targetNode],
    );
    const candidateOps =
      candidate === undefined
        ? []
        : resolveHijackOps(candidate.ops, options.layouts[site.targetNode]);
    const tailOps =
      candidateOps.length === 0 && codecs.length === 0
        ? undefined
        : [...candidateOps, ...codecs];
    if (tailOps !== undefined && options.attachHijacks !== true) return null;
    // Codec edges must end on the DAG engine; a compiler-inserted bridge block
    // has a different site key, so override here instead of relying on the
    // graph-stage `forcedEdgeEngines` map.
    const engines =
      codecs.length > 0 ? [4 as ChaosEngineId] : engineSequence(options, site.edgeKey);
    if (engines === null || engines.length === 0) return null;

    for (let hop = 0; hop < engines.length; hop++) {
      const last = hop === engines.length - 1;
      const to = last
        ? options.layouts[site.targetNode]
        : makePermutation(
            options.slotCount,
            new Set<number>(),
            deriveSubSeed(
              options.seed,
              `chaos-mid:${String(options.functionId)}:${String(edgeId)}:${String(hop)}`,
            ),
          );
      const engine = resolveEngine(
        engines[hop]!,
        options.slotCount,
        options.enabledEngines,
        options.plans,
      );
      if (engine === undefined) return null;
      const plugin = chaosEngineFor(engine);
      if (plugin === undefined) return null;
      const route = last
        ? targetOut32
        : deriveSubSeed(
            options.seed,
            `chaos-route:${String(options.functionId)}:${String(edgeId)}:${String(hop)}`,
          );
      const attached =
        options.attachHijacks === true &&
        last &&
        plugin.capabilities.supportsEntanglement &&
        tailOps !== undefined;
      const synthesized = plugin.synthesize({
        seed: deriveSubSeed(
          options.seed,
          `chaos-prog:${String(options.functionId)}:${String(edgeId)}:${String(hop)}`,
        ),
        slotCount: options.slotCount,
        perm: layoutOrder(options.slotCount, from, to),
        targetOut32: route,
        salt,
        ...(options.plans?.get(engine) === undefined
          ? {}
          : { plan: options.plans.get(engine) }),
        ...(attached && tailOps !== undefined ? { hijackedOps: tailOps } : {}),
      });
      if (synthesized === null) return null;
      hops.push({ engine, ticket: synthesized.ticket, prog: synthesized.prog });
      resolvedEngines.push(engine);
      bytes += synthesized.prog.length;
      salt = route;
      from = to;
      if (bytes > budget) return null;
    }

    const lastEngine = resolvedEngines[resolvedEngines.length - 1];
    const entangles =
      tailOps !== undefined &&
      lastEngine !== undefined &&
      (chaosEngineFor(lastEngine)?.capabilities.supportsEntanglement ?? false);
    if (tailOps !== undefined && !entangles) return null;
    const removeOps =
      candidate !== undefined && entangles
        ? candidate.opIndices.map((opIndex, index) => ({
            blockId: site.globalBlockId,
            opIndex,
            op: candidate.ops[index]!.op,
          }))
        : undefined;

    edges.push({ hops, targetRoute: targetOut32 });
    patches.push({ node: site.node, pc: site.pc, edgeId, salt16 });
    assignments.push({
      edgeKey: site.edgeKey,
      node: site.node,
      pc: site.pc,
      blockId: site.globalBlockId,
      targetNode: site.targetNode,
      engines: resolvedEngines,
      ...(removeOps === undefined ? {} : { removeOps }),
      ...(entangles && tailOps !== undefined ? { hijackedOps: tailOps } : {}),
    });
  }

  return { edges, patches, bytes, assignments };
}

export function planChaosEdges(
  nodes: readonly VmNodeCode[],
  options: ChaosPlannerOptions,
): ChaosPlan | null {
  const sites = collectSites(nodes, options.functionId, options.blockIds, options.superops);
  if (sites === null || sites.length === 0 || sites.length > 0xffff) return null;
  const ordered = [...sites].sort(
    (left, right) => left.node - right.node || left.blockId - right.blockId || left.pc - right.pc,
  );
  const full = buildPlan(ordered, options);
  if (full !== null) return full;
  if (options.forcedEdgeEngines !== undefined) return null;
  if (options.maxHops === 1) return null;
  // Budget overflow collapses the hop count before giving up on chaos entirely.
  const reduced: ChaosPlannerOptions =
    options.forcedEngines === undefined
      ? { ...options, maxHops: 1 }
      : { ...options, maxHops: 1, forcedEngines: options.forcedEngines.slice(0, 1) };
  return buildPlan(ordered, reduced);
}

/** Rewrites the planned sites to `CHAOS_JUMP` and returns fresh node objects. */
export function applyChaosPatches(
  nodes: readonly VmNodeCode[],
  patches: readonly ChaosPatch[],
): VmNodeCode[] {
  if (patches.length === 0) return [...nodes];
  const byNode = new Map<number, ChaosPatch[]>();
  for (const patch of patches) {
    const list = byNode.get(patch.node);
    if (list === undefined) byNode.set(patch.node, [patch]);
    else list.push(patch);
  }
  return nodes.map((node, index) => {
    const list = byNode.get(index);
    if (list === undefined) return node;
    const code = new Uint16Array(node.code);
    for (const patch of list) {
      code[patch.pc] = Op.CHAOS_JUMP;
      code[patch.pc + 1] = patch.edgeId;
      code[patch.pc + 2] = patch.salt16;
    }
    return { ...node, code };
  });
}
