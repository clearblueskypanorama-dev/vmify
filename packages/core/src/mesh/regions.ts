import type { BasicBlock, FunctionIR } from '../ir/types.js';
import { terminatorTargets } from '../ir/loops.js';
import {
  ARCHETYPES,
  ARCHETYPE_ID,
  opArchetype,
  terminatorArchetype,
  type Archetype,
} from './archetypes.js';

export interface MeshRegion {
  /** Dense region index in block-id order. */
  readonly id: number;
  /** Blocks owned by the region, ascending. */
  readonly blocks: readonly number[];
  /** First block id, used for deterministic ordering. */
  readonly firstBlock: number;
  /** Dominant archetype hint from the opcode histogram. */
  readonly archetype: Archetype;
}

export interface MeshRegionLayout {
  readonly regions: readonly MeshRegion[];
  /** Block id to dense region id. */
  readonly regionOf: ReadonlyMap<number, number>;
}

class Dsu {
  private readonly parent: number[];

  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, index) => index);
  }

  find(value: number): number {
    let root = value;
    while (this.parent[root] !== root) root = this.parent[root]!;
    while (this.parent[value] !== root) {
      const next = this.parent[value]!;
      this.parent[value] = root;
      value = next;
    }
    return root;
  }

  union(left: number, right: number): void {
    const a = this.find(left);
    const b = this.find(right);
    if (a !== b) this.parent[b] = a;
  }
}

/** Tarjan SCCs over the explicit CFG; every non-trivial SCC is a cycle. */
function stronglyConnected(blocks: readonly BasicBlock[]): number[][] {
  const byId = new Map(blocks.map((block) => [block.id, block]));
  const successors = new Map<number, number[]>();
  for (const block of blocks) {
    successors.set(
      block.id,
      terminatorTargets(block.terminator).filter((target) => byId.has(target)),
    );
  }

  let nextIndex = 0;
  const index = new Map<number, number>();
  const low = new Map<number, number>();
  const onStack = new Set<number>();
  const stack: number[] = [];
  const components: number[][] = [];

  const visit = (id: number): void => {
    index.set(id, nextIndex);
    low.set(id, nextIndex);
    nextIndex++;
    stack.push(id);
    onStack.add(id);
    for (const target of successors.get(id) ?? []) {
      if (!index.has(target)) {
        visit(target);
        low.set(id, Math.min(low.get(id)!, low.get(target)!));
      } else if (onStack.has(target)) {
        low.set(id, Math.min(low.get(id)!, index.get(target)!));
      }
    }
    if (low.get(id) === index.get(id)) {
      const component: number[] = [];
      for (;;) {
        const member = stack.pop()!;
        onStack.delete(member);
        component.push(member);
        if (member === id) break;
      }
      components.push(component);
    }
  };

  for (const block of blocks) {
    if (!index.has(block.id)) visit(block.id);
  }
  return components;
}

function opWeight(name: string): number {
  // Plumbing opcodes appear in every role; they must not drown the signal.
  if (name === 'CONST' || name === 'MOV' || name === 'LOAD_UNINIT' || name === 'CHECK_TDZ') {
    return 0;
  }
  if (name === 'AWAIT') return 8;
  const archetype = opArchetype(name);
  if (archetype === 'data') return 3;
  if (archetype === 'control') return 2;
  return 2;
}

export function weighRegion(
  fn: FunctionIR,
  blockIds: readonly number[],
): Record<Archetype, number> {
  const byId = new Map(fn.blocks.map((block) => [block.id, block]));
  const weights: Record<Archetype, number> = { compute: 0, data: 0, control: 0, async: 0 };
  for (const id of blockIds) {
    const block = byId.get(id);
    if (block === undefined) continue;
    for (const op of block.ops) weights[opArchetype(op.op) ?? 'compute'] += opWeight(op.op);
    const terminator = terminatorArchetype(block.terminator.op);
    weights[terminator] += terminator === 'async' ? 8 : 0;
  }
  return weights;
}

export function dominantArchetype(weights: Record<Archetype, number>): Archetype {
  let best: Archetype = 'compute';
  let bestWeight = -1;
  // Declaration order doubles as the tie-break: compute wins ties.
  for (const archetype of ARCHETYPES) {
    if (weights[archetype] > bestWeight) {
      best = archetype;
      bestWeight = weights[archetype];
    }
  }
  return best;
}

function mergeBlockIds(fn: FunctionIR, entry: { tryStartBlock: number; tryEndBlock: number }): number[] {
  // Lowering keeps block ids monotonic across a try span; the mesh rewrite
  // already relies on the same range check.
  const ids: number[] = [];
  for (const block of fn.blocks) {
    if (block.id >= entry.tryStartBlock && block.id <= entry.tryEndBlock) ids.push(block.id);
  }
  return ids;
}

/**
 * Groups blocks into edge-closed regions before any node assignment.
 *
 * A region is the smallest unit that can move without splitting a natural
 * loop, a `try`/`catch`/`finally` span, or an `await` suspension point. The
 * partitioner never shards these, so a hot loop never pays a `MESH_JUMP` and
 * `finally` never crosses a node boundary.
 */
export function buildRegions(fn: FunctionIR): MeshRegionLayout {
  const ids = fn.blocks.map((block) => block.id);
  const indexOf = new Map(ids.map((id, index) => [id, index]));
  const dsu = new Dsu(ids.length);
  const unionIds = (left: number, right: number): void => {
    const a = indexOf.get(left);
    const b = indexOf.get(right);
    if (a !== undefined && b !== undefined) dsu.union(a, b);
  };

  for (const component of stronglyConnected(fn.blocks)) {
    if (component.length < 2) continue;
    const first = component[0]!;
    for (const member of component.slice(1)) unionIds(first, member);
  }

  for (const entry of fn.exceptions) {
    const tryBlocks = mergeBlockIds(fn, entry);
    if (tryBlocks.length === 0) continue;
    const anchor = tryBlocks[0]!;
    for (const block of tryBlocks.slice(1)) unionIds(anchor, block);
    if (entry.catchBlock !== null) unionIds(anchor, entry.catchBlock);
    if (entry.finallyBlock !== null) unionIds(anchor, entry.finallyBlock);
  }

  for (const block of fn.blocks) {
    if (block.terminator.op !== 'AWAIT') continue;
    unionIds(block.id, block.terminator.resumeBlock);
  }

  const groups = new Map<number, number[]>();
  for (const id of ids) {
    const root = dsu.find(indexOf.get(id)!);
    const list = groups.get(root);
    if (list === undefined) groups.set(root, [id]);
    else list.push(id);
  }

  const ordered = [...groups.values()]
    .map((blocks) => [...blocks].sort((a, b) => a - b))
    .sort((a, b) => a[0]! - b[0]!);

  const regions: MeshRegion[] = ordered.map((blocks, id) => ({
    id,
    blocks,
    firstBlock: blocks[0]!,
    archetype: dominantArchetype(weighRegion(fn, blocks)),
  }));

  const regionOf = new Map<number, number>();
  for (const region of regions) {
    for (const block of region.blocks) regionOf.set(block, region.id);
  }
  return { regions, regionOf };
}

/** Block count per region, used by the node merge heuristic. */
export function regionSize(region: MeshRegion): number {
  return region.blocks.length;
}

export function archetypeIndexOf(name: Archetype): number {
  return ARCHETYPE_ID[name];
}
