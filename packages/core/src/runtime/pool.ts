import { DIGEST_SEED, digestChaos, digestMix, digestNode } from './integrity.js';
import { releaseFramePerCall } from './percall.js';
import type { Frame, VmFunction, VmNodeCode, VmProgram } from './types.js';

/**
 * Lazy node pool and `code-only` node sealing (`M2.4`, `docs/IR.md` §4.13).
 *
 * Sealing never touches `consts` or `permutation`; it XORs `node.code` with a
 * keystream derived from the `INV-C1` chain so a runtime can respawn a cold
 * node without keeping plaintext bytecode resident.
 */
export const DEFAULT_MAX_RESIDENT_NODES = 4;

const NODE_KEY_SPACE = 65536;
const FALLBACK_KEY = 0x6d2b79f5;

export interface NodePoolStats {
  spawns: number;
  evictions: number;
  wipes: number;
  softCapOverflows: number;
  activeNodes: number;
  totalPins: number;
}

function createStats(): NodePoolStats {
  return {
    spawns: 0,
    evictions: 0,
    wipes: 0,
    softCapOverflows: 0,
    activeNodes: 0,
    totalPins: 0,
  };
}

function xorshift32(state: number): number {
  let value = state >>> 0;
  value ^= value << 13;
  value ^= value >>> 17;
  value ^= value << 5;
  return value >>> 0;
}

/** Seed mixed into node 0 before the stored chain digests. */
export function nodeChainSeed(fn: VmFunction): number {
  return fn.chaos !== undefined && fn.chaos.length > 0
    ? digestChaos(fn.chaos, DIGEST_SEED)
    : DIGEST_SEED;
}

/** `prevDigest(k)` from `docs/IR.md` §4.13: the previous node's stored digest. */
export function previousNodeDigest(fn: VmFunction, nodeIndex: number): number {
  if (nodeIndex === 0) return nodeChainSeed(fn);
  return fn.nodes?.[nodeIndex - 1]?.digest ?? DIGEST_SEED;
}

function nodeKey(fnId: number, nodeIndex: number, prevDigest: number): number {
  return digestMix(digestMix(prevDigest, fnId), nodeIndex) || FALLBACK_KEY;
}

/** Keystream XOR; sealing and unsealing are the same operation. */
function transformCode(code: Uint16Array, key: number): Uint16Array {
  const out = new Uint16Array(code.length);
  let state = key >>> 0;
  for (let i = 0; i < code.length; i++) {
    state = xorshift32(state);
    out[i] = code[i]! ^ (state & 0xffff);
  }
  return out;
}

/** Decrypts one node into a fresh buffer; unsealed code is returned as-is. */
export function unsealNodeCode(
  node: VmNodeCode,
  fnId: number,
  nodeIndex: number,
  prevDigest: number,
): Uint16Array {
  if (node.sealed !== true) return node.code;
  return transformCode(node.code, nodeKey(fnId, nodeIndex, prevDigest));
}

/**
 * Seals every mesh function and re-fixes the `INV-C1` chain over the ciphertext.
 * The pipeline validates plaintext first, then seals before packing/emitting.
 */
export function sealProgramNodes(program: VmProgram): VmProgram {
  let changed = false;
  const functions = program.functions.map((fn, fnId) => {
    if (fn.nodes === undefined || fn.nodes.length === 0) return fn;
    if (fn.nodes.every((node) => node.sealed === true)) return fn;
    changed = true;
    let previous = nodeChainSeed(fn);
    const nodes = fn.nodes.map((node, nodeIndex) => {
      const code = transformCode(node.code, nodeKey(fnId, nodeIndex, previous));
      const digest = digestNode({ ...node, code, sealed: true }, previous);
      previous = digest;
      return { ...node, code, digest, sealed: true };
    });
    return { ...fn, code: nodes[0]!.code, nodes };
  });
  return changed ? { ...program, functions } : program;
}

export function programHasSealedNodes(program: VmProgram): boolean {
  return program.functions.some(
    (fn) => fn.nodes?.some((node) => node.sealed === true) === true,
  );
}

/** Plaintext view of every node in a function; used by analysis and emission. */
export function plainNodeCodes(fn: VmFunction, fnId: number): Uint16Array[] {
  if (fn.nodes === undefined || fn.nodes.length === 0) return [];
  return fn.nodes.map((node, nodeIndex) =>
    unsealNodeCode(node, fnId, nodeIndex, previousNodeDigest(fn, nodeIndex)),
  );
}

interface PoolEntry {
  code: Uint16Array;
  pins: number;
}

/**
 * LRU node pool keyed by `fnId * 65536 + nodeIndex`. Pinned entries are never
 * evicted; when every resident node is pinned the cap becomes a soft cap.
 */
export class NodePool {
  private readonly entries = new Map<number, PoolEntry>();
  readonly stats: NodePoolStats;

  constructor(
    private readonly program: VmProgram,
    private readonly maxResidentNodes: number = DEFAULT_MAX_RESIDENT_NODES,
    stats?: NodePoolStats,
  ) {
    this.stats = stats ?? createStats();
    this.stats.activeNodes = 0;
    this.stats.totalPins = 0;
  }

  get size(): number {
    return this.entries.size;
  }

  get pinned(): number {
    return this.stats.totalPins;
  }

  /** Pins `(fnId, nodeIndex)` and returns its decrypted code. */
  acquire(fnId: number, nodeIndex: number): Uint16Array {
    const key = fnId * NODE_KEY_SPACE + nodeIndex;
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      existing.pins++;
      this.stats.totalPins++;
      this.touch(key, existing);
      this.evict();
      return existing.code;
    }
    const entry = this.spawn(fnId, nodeIndex);
    entry.pins = 1;
    this.stats.totalPins++;
    this.entries.set(key, entry);
    this.stats.activeNodes = this.entries.size;
    this.evict();
    return entry.code;
  }

  /** Drops one pin; `pins === 0` entries become eviction candidates. */
  release(fnId: number, nodeIndex: number): void {
    const key = fnId * NODE_KEY_SPACE + nodeIndex;
    const entry = this.entries.get(key);
    if (entry === undefined) return;
    if (entry.pins > 0) {
      entry.pins--;
      this.stats.totalPins = Math.max(0, this.stats.totalPins - 1);
    }
    this.evict();
  }

  /**
   * Re-binds a frame that should already be pinned. If the entry is missing
   * (defensive recovery), it is respawned with a protective pin so eviction
   * cannot wipe the active frame's code.
   */
  ensureNode(fnId: number, nodeIndex: number): Uint16Array {
    const key = fnId * NODE_KEY_SPACE + nodeIndex;
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      this.touch(key, existing);
      return existing.code;
    }
    const entry = this.spawn(fnId, nodeIndex);
    entry.pins = 1;
    this.stats.totalPins++;
    this.entries.set(key, entry);
    this.stats.activeNodes = this.entries.size;
    return entry.code;
  }

  private spawn(fnId: number, nodeIndex: number): PoolEntry {
    const fn = this.program.functions[fnId];
    const node = fn?.nodes?.[nodeIndex];
    if (fn === undefined || node === undefined) {
      throw new RangeError(`Unknown mesh node ${String(nodeIndex)} in function ${String(fnId)}`);
    }
    this.stats.spawns++;
    const code =
      node.sealed === true
        ? unsealNodeCode(node, fnId, nodeIndex, previousNodeDigest(fn, nodeIndex))
        : node.code.slice();
    return { code, pins: 0 };
  }

  private touch(key: number, entry: PoolEntry): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  private evict(): void {
    let blocked = false;
    while (this.entries.size > this.maxResidentNodes) {
      let victimKey: number | undefined;
      for (const [key, entry] of this.entries) {
        if (entry.pins === 0) {
          victimKey = key;
          break;
        }
      }
      if (victimKey === undefined) {
        blocked = true;
        break;
      }
      const victim = this.entries.get(victimKey)!;
      victim.code.fill(0);
      this.entries.delete(victimKey);
      this.stats.evictions++;
      this.stats.wipes++;
      this.stats.activeNodes = this.entries.size;
    }
    if (blocked) this.stats.softCapOverflows++;
    this.stats.activeNodes = this.entries.size;
  }
}

/** Releases and drains every pin still held by abandoned frames (idempotent). */
export function releaseExecution(
  pool: NodePool | undefined,
  frames: Frame[],
): void {
  if (pool === undefined) {
    while (frames.length > 0) releaseFramePerCall(frames.pop()!);
    return;
  }
  while (frames.length > 0) {
    const frame = frames.pop()!;
    releaseFramePerCall(frame);
    pool.release(frame.fnId, frame.nodeIndex);
  }
}
