import { oddInverse } from '../runtime/chaos/invertible.js';
import type { EdgeTailOp } from '../runtime/types.js';
import { deriveSubSeed } from '../mutation/seed.js';
import {
  IR_OPS,
  readSlotsOf,
  readTerminatorSlots,
  writeSlotsOf,
  writeTerminatorSlots,
} from '../ir/spec.js';
import type {
  BasicBlock,
  ConstantValue,
  IrOp,
} from '../ir/types.js';
import type { MeshFunctionGraph, RegionNode } from './types.js';
import { analyzeLiveness, type LivenessAnalysis } from './liveness.js';

/**
 * Hot-loop domain encoding (`V2-8d`).
 *
 * The first cut covers the 0-op closures the design keeps for v1: affine
 * `E(x) = a*x` with odd `a` (`linear_mul`) and XOR masking `E(x) = x ^ M`.
 * Slots are only encoded when every in-node definition and use stays inside the
 * matching closed set; cross-node edges carry the encode/decode codecs.
 */

export type DomainMode = 'affine' | 'xor';

export interface DomainSlotSpec {
  readonly slot: number;
  readonly mode: DomainMode;
  /** Affine multiplier or XOR mask. */
  readonly factor: number;
}

export interface DomainNodePlan {
  readonly node: RegionNode;
  readonly slots: ReadonlyMap<number, DomainSlotSpec>;
  /** Encode codecs keyed by the target node's global block id. */
  readonly encodeByBlock: ReadonlyMap<number, readonly EdgeTailOp[]>;
  /** Decode codecs keyed by `${targetNode}:${targetGlobalBlock}`. */
  readonly decodeByEdge: ReadonlyMap<string, readonly EdgeTailOp[]>;
  /** Constants appended for rewritten `CONST` ops, in index order. */
  readonly addedConstants: readonly ConstantValue[];
}

export interface DomainPlanOptions {
  readonly seed: number;
  /** Current module constant pool, including earlier plans' additions. */
  readonly constants: readonly ConstantValue[];
}

const AFFINE_DEF_OPS = new Set(['CONST', 'MOV', 'ADD_I32', 'SUB_I32', 'MUL_I32', 'IMUL32']);
const AFFINE_USE_OPS = new Set([
  'MOV',
  'CHECK_TDZ',
  'ADD_I32',
  'SUB_I32',
  'MUL_I32',
  'IMUL32',
]);
const XOR_DEF_OPS = new Set(['CONST', 'MOV', 'BIT_XOR', 'BIT_NOT']);
const XOR_USE_OPS = new Set(['MOV', 'CHECK_TDZ', 'BIT_XOR', 'BIT_NOT']);
const MULTIPLY_OPS = new Set(['MUL_I32', 'IMUL32']);

interface NormalizedFunction {
  readonly blocks: readonly BasicBlock[];
  readonly entryId: number;
  readonly idByGlobal: ReadonlyMap<number, number>;
  readonly idByNodeLocal: ReadonlyMap<string, number>;
}

function nodeLocalKey(nodeId: number, local: number): string {
  return `${String(nodeId)}:${String(local)}`;
}

function normalizeFunction(fn: MeshFunctionGraph): NormalizedFunction {
  const blocks: BasicBlock[] = [];
  const idByGlobal = new Map<number, number>();
  const idByNodeLocal = new Map<string, number>();
  for (const node of fn.nodes) {
    node.blocks.forEach((block, local) => {
      const id = blocks.length;
      const source = node.sourceBlockIds[local];
      if (source !== undefined) idByGlobal.set(source, id);
      idByNodeLocal.set(nodeLocalKey(node.id, local), id);
      blocks.push({ ...block, id });
    });
  }
  const entryId = idByNodeLocal.get(nodeLocalKey(0, 0)) ?? blocks[0]!.id;
  return { blocks, entryId, idByGlobal, idByNodeLocal };
}

function exactInt32(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined;
  if (Object.is(value, -0)) return undefined;
  if (value < -0x80000000 || value > 0x7fffffff) return undefined;
  return value | 0;
}

function constantValueOf(constants: readonly ConstantValue[], index: number): number | undefined {
  const entry = constants[index];
  return entry?.kind === 'number' ? exactInt32(entry.value) : undefined;
}

interface Interner {
  readonly constants: ConstantValue[];
  readonly added: ConstantValue[];
  intern(value: number): number;
}

function makeInterner(constants: readonly ConstantValue[]): Interner {
  const added: ConstantValue[] = [];
  const base = [...constants];
  const intern = (value: number): number => {
    const existing = base.findIndex(
      (entry) => entry.kind === 'number' && Object.is(entry.value, value),
    );
    if (existing >= 0) return existing;
    const addedIndex = added.findIndex(
      (entry) => entry.kind === 'number' && Object.is(entry.value, value),
    );
    if (addedIndex >= 0) return base.length + addedIndex;
    added.push({ kind: 'number', value });
    return base.length + added.length - 1;
  };
  return { constants: base, added, intern };
}

function oddFactor(seed: number, fnId: number, nodeId: number): number {
  let value = deriveSubSeed(seed, `domain-a:${String(fnId)}:${String(nodeId)}`) >>> 0;
  value |= 1;
  if (value === 1) value = 3;
  return value | 0;
}

function xorMask(seed: number, fnId: number, nodeId: number): number {
  const value = deriveSubSeed(seed, `domain-x:${String(fnId)}:${String(nodeId)}`) >>> 0;
  return value === 0 ? 0x9e3779b9 : value;
}

function uniqueReads(op: IrOp): number[] {
  return [...new Set(readSlotsOf(op))];
}

function uniqueWrites(op: IrOp): number[] {
  return [...new Set(writeSlotsOf(op))];
}

interface OpSite {
  readonly localBlock: number;
  readonly opIndex: number;
  readonly op: IrOp;
}

function collectNodeUsage(node: RegionNode): {
  readonly defs: ReadonlyMap<number, readonly OpSite[]>;
  readonly uses: ReadonlyMap<number, readonly OpSite[]>;
  readonly terminatorUses: ReadonlySet<number>;
} {
  const defs = new Map<number, OpSite[]>();
  const uses = new Map<number, OpSite[]>();
  const terminatorUses = new Set<number>();
  node.blocks.forEach((block, localBlock) => {
    block.ops.forEach((op, opIndex) => {
      const site = { localBlock, opIndex, op };
      for (const slot of uniqueReads(op)) {
        const list = uses.get(slot);
        if (list === undefined) uses.set(slot, [site]);
        else list.push(site);
      }
      for (const slot of uniqueWrites(op)) {
        const list = defs.get(slot);
        if (list === undefined) defs.set(slot, [site]);
        else list.push(site);
      }
    });
    for (const slot of readTerminatorSlots(block.terminator)) terminatorUses.add(slot);
  });
  return { defs, uses, terminatorUses };
}

function protectedConstants(
  node: RegionNode,
  constants: ReadonlyMap<number, number>,
): Set<number> {
  const protectedSlots = new Set<number>();
  for (const block of node.blocks) {
    for (const op of block.ops) {
      if (MULTIPLY_OPS.has(op.op)) {
        const reads = uniqueReads(op);
        for (const slot of reads) if (constants.has(slot)) protectedSlots.add(slot);
      } else if (op.op === 'BIT_XOR') {
        const reads = uniqueReads(op);
        for (const slot of reads) if (constants.has(slot)) protectedSlots.add(slot);
      }
    }
  }
  return protectedSlots;
}

function chooseMode(
  defs: readonly IrOp[],
  uses: readonly IrOp[],
): DomainMode | undefined {
  const affineDefs = defs.every((op) => AFFINE_DEF_OPS.has(op.op));
  const affineUses = uses.every((op) => AFFINE_USE_OPS.has(op.op));
  const xorDefs = defs.every((op) => XOR_DEF_OPS.has(op.op));
  const xorUses = uses.every((op) => XOR_USE_OPS.has(op.op));
  const affine = affineDefs && affineUses;
  const xor = xorDefs && xorUses;
  if (affine && xor) {
    const all = [...defs, ...uses];
    const arithmetic = all.some(
      (op) => op.op === 'ADD_I32' || op.op === 'SUB_I32' || MULTIPLY_OPS.has(op.op),
    );
    if (arithmetic) return 'affine';
    const bitwise = all.some((op) => op.op === 'BIT_XOR' || op.op === 'BIT_NOT');
    return bitwise ? 'xor' : 'affine';
  }
  if (affine) return 'affine';
  if (xor) return 'xor';
  return undefined;
}

function opValid(
  op: IrOp,
  modeOf: ReadonlyMap<number, DomainMode>,
  constants: ReadonlyMap<number, number>,
  int32At: (slot: number) => boolean,
): boolean {
  const encoded = [...uniqueReads(op), ...uniqueWrites(op)].filter((slot) => modeOf.has(slot));
  if (encoded.length === 0) return true;
  switch (op.op) {
    case 'CONST':
      return true;
    case 'CHECK_TDZ':
      return true;
    case 'MOV': {
      const dst = modeOf.get(op.dst);
      const src = modeOf.get(op.src);
      if (dst === undefined && src === undefined) return true;
      if (dst !== undefined && src !== undefined) return dst === src;
      if (dst !== undefined) return int32At(op.src);
      return true;
    }
    case 'ADD_I32':
    case 'SUB_I32':
      return (
        modeOf.get(op.dst) === 'affine' &&
        modeOf.get(op.a) === 'affine' &&
        modeOf.get(op.b) === 'affine'
      );
    case 'MUL_I32':
    case 'IMUL32': {
      if (modeOf.get(op.dst) !== 'affine') return false;
      const a = modeOf.get(op.a);
      const b = modeOf.get(op.b);
      const constantSlot =
        a === 'affine' && b === undefined && constants.has(op.b)
          ? op.b
          : b === 'affine' && a === undefined && constants.has(op.a)
            ? op.a
            : undefined;
      if (constantSlot === undefined) return false;
      // `MUL_I32` is `(a*b)|0`; only promote when the raw product stays exact
      // in a double (|v| <= 2^31, |C| <= 2^22).
      if (op.op === 'MUL_I32' && Math.abs(constants.get(constantSlot)!) > 0x400000) {
        return false;
      }
      return true;
    }
    case 'BIT_XOR': {
      if (modeOf.get(op.dst) !== 'xor') return false;
      const a = modeOf.get(op.a);
      const b = modeOf.get(op.b);
      if (a === 'xor' && b === undefined && constants.has(op.b)) return true;
      if (b === 'xor' && a === undefined && constants.has(op.a)) return true;
      return false;
    }
    case 'BIT_NOT':
      return modeOf.get(op.dst) === 'xor' && modeOf.get(op.src) === 'xor';
    default:
      return false;
  }
}

function refineModes(
  node: RegionNode,
  modeOf: Map<number, DomainMode>,
  constants: ReadonlyMap<number, number>,
  int32At: (localBlock: number, opIndex: number, slot: number) => boolean,
): boolean {
  for (let round = 0; round < 32; round++) {
    const drop = new Set<number>();
    node.blocks.forEach((block, localBlock) => {
      block.ops.forEach((op, opIndex) => {
        if (opValid(op, modeOf, constants, (slot) => int32At(localBlock, opIndex, slot))) return;
        for (const slot of [...uniqueReads(op), ...uniqueWrites(op)]) {
          if (modeOf.has(slot)) drop.add(slot);
        }
      });
      for (const slot of readTerminatorSlots(block.terminator)) {
        if (modeOf.has(slot)) drop.add(slot);
      }
      for (const slot of writeTerminatorSlots(block.terminator)) {
        if (modeOf.has(slot)) drop.add(slot);
      }
    });
    if (drop.size === 0) return modeOf.size > 0;
    for (const slot of drop) modeOf.delete(slot);
    if (modeOf.size === 0) return false;
  }
  return false;
}

function encodeOp(spec: DomainSlotSpec): EdgeTailOp {
  return spec.mode === 'affine'
    ? { op: 'AFFINE32', dst: spec.slot, a: spec.slot, odd: spec.factor, add: 0 }
    : { op: 'XOR_MASK', dst: spec.slot, a: spec.slot, mask: spec.factor };
}

function decodeOp(spec: DomainSlotSpec): EdgeTailOp {
  return spec.mode === 'affine'
    ? { op: 'AFFINE32', dst: spec.slot, a: spec.slot, odd: oddInverse(spec.factor), add: 0 }
    : { op: 'XOR_MASK', dst: spec.slot, a: spec.slot, mask: spec.factor };
}

function mergeOps(
  map: Map<number | string, EdgeTailOp[]>,
  key: number | string,
  ops: readonly EdgeTailOp[],
): void {
  if (ops.length === 0) return;
  const list = map.get(key);
  if (list === undefined) map.set(key, [...ops]);
  else list.push(...ops);
}

export function planDomainEncoding(
  fn: MeshFunctionGraph,
  node: RegionNode,
  options: DomainPlanOptions,
): DomainNodePlan | null {
  if (fn.nodes.length < 2 || node.id === 0 || !node.isHot || node.exceptions.length > 0) {
    return null;
  }
  if (node.blocks.length === 0) return null;

  const view = normalizeFunction(fn);
  const analysis: LivenessAnalysis = analyzeLiveness(view.blocks, {
    moduleConstants: options.constants,
    slotCount: fn.localCount,
    entryBlockId: view.entryId,
    resolveTarget: (target) => view.idByGlobal.get(target),
  });

  const { defs, uses, terminatorUses } = collectNodeUsage(node);
  const protectedSlots = protectedConstants(node, analysis.constants);
  const normalized = (local: number): number | undefined =>
    view.idByNodeLocal.get(nodeLocalKey(node.id, local));
  const int32At = (localBlock: number, opIndex: number, slot: number): boolean => {
    const id = normalized(localBlock);
    if (id === undefined) return false;
    return analysis.before.get(id)?.get(opIndex)?.get(slot)?.int32 === true;
  };
  const resultInt32 = (site: OpSite): boolean => {
    const id = normalized(site.localBlock);
    if (id === undefined) return false;
    const state = analysis.before.get(id)?.get(site.opIndex);
    if (state === undefined) return false;
    if (site.op.op === 'CONST') {
      return constantValueOf(options.constants, site.op.constIdx) !== undefined;
    }
    if (site.op.op === 'MOV') return state.get(site.op.src)?.int32 === true;
    if (!IR_OPS[site.op.op].int32Closed) return false;
    return uniqueReads(site.op).every((read) => state.get(read)?.int32 === true);
  };
  const modeOf = new Map<number, DomainMode>();
  for (const [slot, useSites] of uses) {
    if (protectedSlots.has(slot) || terminatorUses.has(slot)) continue;
    if (!useSites.every((site) => int32At(site.localBlock, site.opIndex, slot))) continue;
    const defSites = defs.get(slot) ?? [];
    if (!defSites.every(resultInt32)) continue;
    const mode = chooseMode(
      defSites.map((site) => site.op),
      useSites.map((site) => site.op),
    );
    if (mode !== undefined) modeOf.set(slot, mode);
  }
  if (modeOf.size === 0 || !refineModes(node, modeOf, analysis.constants, int32At)) {
    return null;
  }

  const affineFactor = oddFactor(options.seed, fn.fnId, node.id);
  const mask = xorMask(options.seed, fn.fnId, node.id);
  const slots = new Map<number, DomainSlotSpec>();
  for (const [slot, mode] of modeOf) {
    slots.set(slot, { slot, mode, factor: mode === 'affine' ? affineFactor : mask });
  }

  const interner = makeInterner(options.constants);
  const conversion = (slot: number, spec: DomainSlotSpec, source: number, encode: boolean): IrOp[] => {
    const constant =
      spec.mode === 'affine'
        ? encode
          ? spec.factor
          : oddInverse(spec.factor)
        : spec.factor;
    const constIdx = interner.intern(constant);
    return [
      { op: 'CONST', dst: slot, constIdx },
      spec.mode === 'affine'
        ? { op: 'IMUL32', dst: slot, a: source, b: slot }
        : { op: 'BIT_XOR', dst: slot, a: source, b: slot },
    ];
  };
  const blocks = node.blocks.map((block) => {
    const ops: IrOp[] = [];
    for (const op of block.ops) {
      const dstSpec = op.op === 'CONST' || op.op === 'MUL_I32' || op.op === 'MOV'
        ? slots.get(op.dst)
        : undefined;
      if (op.op === 'CONST' && dstSpec !== undefined) {
        const value = constantValueOf(interner.constants, op.constIdx);
        if (value === undefined) {
          ops.push(op);
          continue;
        }
        const encoded =
          dstSpec.mode === 'affine'
            ? Math.imul(value, dstSpec.factor) | 0
            : (value ^ dstSpec.factor) | 0;
        ops.push({ op: 'CONST', dst: op.dst, constIdx: interner.intern(encoded) });
        continue;
      }
      if (op.op === 'MUL_I32' && dstSpec !== undefined) {
        ops.push({ op: 'IMUL32', dst: op.dst, a: op.a, b: op.b });
        continue;
      }
      if (op.op === 'MOV' && op.dst !== op.src) {
        const srcSpec = slots.get(op.src);
        if (dstSpec !== undefined && srcSpec === undefined) {
          ops.push(...conversion(op.dst, dstSpec, op.src, true));
          continue;
        }
        if (dstSpec === undefined && srcSpec !== undefined) {
          ops.push(...conversion(op.dst, srcSpec, op.src, false));
          continue;
        }
      }
      ops.push(op);
    }
    return { ...block, ops };
  });

  const encodeByBlock = new Map<number, EdgeTailOp[]>();
  const decodeByEdge = new Map<string, EdgeTailOp[]>();
  const slotList = [...slots.values()];
  for (const edge of fn.edges) {
    if (edge.toNode === node.id) {
      const targetGlobal = node.sourceBlockIds[edge.toLocalBlock];
      const normalized = view.idByNodeLocal.get(nodeLocalKey(node.id, edge.toLocalBlock));
      if (targetGlobal === undefined || normalized === undefined) return null;
      const liveIn = analysis.blocks.get(normalized)?.liveIn ?? new Set<number>();
      mergeOps(
        encodeByBlock,
        targetGlobal,
        slotList.filter((spec) => liveIn.has(spec.slot)).map(encodeOp),
      );
    }
    if (edge.fromNode === node.id) {
      const sourceGlobal = node.sourceBlockIds[edge.fromLocalBlock];
      const normalizedSource = view.idByNodeLocal.get(nodeLocalKey(node.id, edge.fromLocalBlock));
      const normalizedTarget = view.idByNodeLocal.get(
        nodeLocalKey(edge.toNode, edge.toLocalBlock),
      );
      const targetGlobal = fn.nodes[edge.toNode]?.sourceBlockIds[edge.toLocalBlock];
      if (
        sourceGlobal === undefined ||
        normalizedSource === undefined ||
        normalizedTarget === undefined ||
        targetGlobal === undefined
      ) {
        return null;
      }
      const liveOut = analysis.blocks.get(normalizedSource)?.liveOut ?? new Set<number>();
      const liveIn = analysis.blocks.get(normalizedTarget)?.liveIn ?? new Set<number>();
      const key = `${String(edge.toNode)}:${String(targetGlobal)}`;
      mergeOps(
        decodeByEdge,
        key,
        slotList
          .filter((spec) => liveOut.has(spec.slot) && liveIn.has(spec.slot))
          .map(decodeOp),
      );
    }
  }

  return {
    node: { ...node, blocks },
    slots,
    encodeByBlock,
    decodeByEdge,
    addedConstants: interner.added,
  };
}
