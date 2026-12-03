import type {
  VmBlockStart,
  VmChaosEdge,
  VmFunction,
  VmHandler,
  VmNodeCode,
  VmProgram,
} from '../runtime/types.js';
import { ByteReader, ByteWriter } from './bytes.js';

const LEGACY_VERSION = 2;
const CHAOS_VERSION = 3;

const NODE_FLAG_ENGINE = 1;
const NODE_FLAG_PERMUTATION = 2;
const NODE_FLAG_DIGEST = 4;

const TAG_UNDEFINED = 0;
const TAG_NULL = 1;
const TAG_FALSE = 2;
const TAG_TRUE = 3;
const TAG_NUMBER = 4;
const TAG_STRING = 5;
const TAG_BIGINT = 6;
const TAG_REGEXP = 7;

const FLAG_ASYNC = 1;
const FLAG_ARROW = 2;
const FLAG_NODES = 4;
const FLAG_ENGINE = 8;
const FLAG_CHAOS = 16;

function writeCode(writer: ByteWriter, code: Uint16Array): void {
  writer.varint(code.length);
  for (const word of code) writer.varint(word);
}

function readCode(reader: ByteReader): Uint16Array {
  const length = reader.varint();
  if (length > reader.remaining) throw new RangeError('packed code is truncated');
  const code = new Uint16Array(length);
  for (let i = 0; i < length; i++) code[i] = reader.varint();
  return code;
}

function writeBlocks(writer: ByteWriter, blocks: readonly VmBlockStart[] | undefined): void {
  writer.varint(blocks?.length ?? 0);
  for (const block of blocks ?? []) {
    writer.varint(block.id);
    writer.varint(block.offset);
  }
}

function readBlocks(reader: ByteReader): VmBlockStart[] | undefined {
  const count = reader.varint();
  if (count === 0) return undefined;
  if (count > reader.remaining) throw new RangeError('packed blocks are truncated');
  const blocks: VmBlockStart[] = [];
  for (let i = 0; i < count; i++) blocks.push({ id: reader.varint(), offset: reader.varint() });
  return blocks;
}

function writeHandlers(writer: ByteWriter, handlers: readonly VmHandler[] | undefined): void {
  writer.varint(handlers?.length ?? 0);
  for (const handler of handlers ?? []) {
    writer.varint(handler.tryStart);
    writer.varint(handler.tryEnd);
    writer.varint(handler.catchOffset);
    writer.varint(handler.catchSlot === null ? 0 : handler.catchSlot + 1);
    writer.varint(handler.catchNode === undefined ? 0 : handler.catchNode + 1);
  }
}

function readHandlers(reader: ByteReader): VmHandler[] | undefined {
  const count = reader.varint();
  if (count === 0) return undefined;
  if (count > reader.remaining) throw new RangeError('packed handlers are truncated');
  const handlers: VmHandler[] = [];
  for (let i = 0; i < count; i++) {
    const tryStart = reader.varint();
    const tryEnd = reader.varint();
    const catchOffset = reader.varint();
    const catchSlotValue = reader.varint();
    const catchNodeValue = reader.varint();
    handlers.push({
      tryStart,
      tryEnd,
      catchOffset,
      catchSlot: catchSlotValue === 0 ? null : catchSlotValue - 1,
      ...(catchNodeValue === 0 ? {} : { catchNode: catchNodeValue - 1 }),
    });
  }
  return handlers;
}

function writeConsts(writer: ByteWriter, consts: readonly unknown[]): void {
  writer.varint(consts.length);
  for (const value of consts) {
    if (value === undefined) {
      writer.u8(TAG_UNDEFINED);
    } else if (value === null) {
      writer.u8(TAG_NULL);
    } else if (value === false) {
      writer.u8(TAG_FALSE);
    } else if (value === true) {
      writer.u8(TAG_TRUE);
    } else if (typeof value === 'number') {
      writer.u8(TAG_NUMBER);
      writer.float64(value);
    } else if (typeof value === 'string') {
      writer.u8(TAG_STRING);
      writer.utf16(value);
    } else if (typeof value === 'bigint') {
      writer.u8(TAG_BIGINT);
      writer.utf16(value.toString());
    } else if (value instanceof RegExp) {
      writer.u8(TAG_REGEXP);
      writer.utf16(value.source);
      writer.utf16(value.flags);
    } else {
      throw new TypeError(`packer: unsupported constant type ${typeof value}`);
    }
  }
}

function readConsts(reader: ByteReader): unknown[] {
  const count = reader.varint();
  if (count > reader.remaining) throw new RangeError('packed constants are truncated');
  const consts: unknown[] = [];
  for (let i = 0; i < count; i++) {
    const tag = reader.u8();
    switch (tag) {
      case TAG_UNDEFINED:
        consts.push(undefined);
        break;
      case TAG_NULL:
        consts.push(null);
        break;
      case TAG_FALSE:
        consts.push(false);
        break;
      case TAG_TRUE:
        consts.push(true);
        break;
      case TAG_NUMBER:
        consts.push(reader.float64());
        break;
      case TAG_STRING:
        consts.push(reader.utf16());
        break;
      case TAG_BIGINT:
        consts.push(BigInt(reader.utf16()));
        break;
      case TAG_REGEXP:
        consts.push(new RegExp(reader.utf16(), reader.utf16()));
        break;
      default:
        throw new RangeError(`packed constant tag ${String(tag)} is unknown`);
    }
  }
  return consts;
}

function writeNode(writer: ByteWriter, node: VmNodeCode): void {
  writeCode(writer, node.code);
  writeConsts(writer, node.consts);
  writeBlocks(writer, node.blocks);
  writeHandlers(writer, node.handlers);
  let flags = 0;
  if (node.engine !== undefined) flags |= NODE_FLAG_ENGINE;
  if (node.permutation !== undefined) flags |= NODE_FLAG_PERMUTATION;
  if (node.digest !== undefined) flags |= NODE_FLAG_DIGEST;
  writer.u8(flags);
  if (node.engine !== undefined) writer.varint(node.engine);
  if (node.permutation !== undefined) {
    writer.varint(node.permutation.length);
    for (const slot of node.permutation) writer.varint(slot);
  }
  if (node.digest !== undefined) writer.varint(node.digest);
}

function readNode(reader: ByteReader): VmNodeCode {
  const code = readCode(reader);
  const consts = readConsts(reader);
  const blocks = readBlocks(reader) ?? [];
  const handlers = readHandlers(reader) ?? [];
  const flags = reader.u8();
  const engine = (flags & NODE_FLAG_ENGINE) !== 0 ? reader.varint() : undefined;
  let permutation: number[] | undefined;
  if ((flags & NODE_FLAG_PERMUTATION) !== 0) {
    const length = reader.varint();
    if (length > reader.remaining) throw new RangeError('packed permutation is truncated');
    permutation = [];
    for (let i = 0; i < length; i++) permutation.push(reader.varint());
  }
  const digest = (flags & NODE_FLAG_DIGEST) !== 0 ? reader.varint() : undefined;
  return {
    nodeId: 0,
    code,
    consts,
    blocks,
    handlers,
    ...(engine === undefined ? {} : { engine }),
    ...(permutation === undefined ? {} : { permutation }),
    ...(digest === undefined ? {} : { digest }),
  };
}

function writeChaos(writer: ByteWriter, chaos: readonly VmChaosEdge[]): void {
  writer.varint(chaos.length);
  for (const edge of chaos) {
    writer.varint(edge.hops.length);
    for (const hop of edge.hops) {
      writer.u8(hop.engine);
      writer.varint(hop.ticket);
      writer.varint(hop.prog.length);
      for (const byte of hop.prog) writer.u8(byte);
    }
  }
}

function readChaos(reader: ByteReader): VmChaosEdge[] {
  const edgeCount = reader.varint();
  if (edgeCount > reader.remaining) throw new RangeError('packed chaos table is truncated');
  const edges: VmChaosEdge[] = [];
  for (let i = 0; i < edgeCount; i++) {
    const hopCount = reader.varint();
    if (hopCount > reader.remaining) throw new RangeError('packed chaos edge is truncated');
    const hops = [];
    for (let j = 0; j < hopCount; j++) {
      const engine = reader.u8();
      if (engine > 2) throw new RangeError(`packed chaos engine ${String(engine)} is not supported`);
      const ticket = reader.varint();
      const length = reader.varint();
      if (length > reader.remaining) throw new RangeError('packed chaos program is truncated');
      const prog = new Uint8Array(length);
      for (let k = 0; k < length; k++) prog[k] = reader.u8();
      hops.push({ engine: engine as 0 | 1 | 2, ticket, prog });
    }
    edges.push({ hops });
  }
  return edges;
}

function writeFunction(writer: ByteWriter, fn: VmFunction): void {
  writer.varint(fn.slotCount);
  writer.varint(fn.paramCount);
  writer.varint(fn.capturedSlots.length);
  for (const slot of fn.capturedSlots) writer.varint(slot);

  const hasNodes = fn.nodes !== undefined && fn.nodes.length > 0;
  const hasChaos = fn.chaos !== undefined && fn.chaos.length > 0;
  let flags = 0;
  if (fn.isAsync === true) flags |= FLAG_ASYNC;
  if (fn.isArrow === true) flags |= FLAG_ARROW;
  if (hasNodes) flags |= FLAG_NODES;
  if (fn.engine !== undefined) flags |= FLAG_ENGINE;
  if (hasChaos) flags |= FLAG_CHAOS;
  writer.u8(flags);
  if (fn.engine !== undefined) writer.varint(fn.engine);

  if (hasNodes) {
    writer.varint(fn.nodes!.length);
    for (const node of fn.nodes!) writeNode(writer, node);
  } else {
    writeCode(writer, fn.code);
    writeConsts(writer, fn.consts);
    writeBlocks(writer, fn.blocks);
    writeHandlers(writer, fn.handlers);
  }
  if (hasChaos) writeChaos(writer, fn.chaos!);
}

function readFunction(reader: ByteReader, version: number): VmFunction {
  const slotCount = reader.varint();
  const paramCount = reader.varint();
  const capturedCount = reader.varint();
  if (capturedCount > reader.remaining) throw new RangeError('packed captured slots are truncated');
  const capturedSlots: number[] = [];
  for (let i = 0; i < capturedCount; i++) capturedSlots.push(reader.varint());

  const flags = reader.u8();
  const shared = {
    slotCount,
    paramCount,
    capturedSlots,
    isAsync: (flags & FLAG_ASYNC) !== 0,
    isArrow: (flags & FLAG_ARROW) !== 0,
    ...((flags & FLAG_ENGINE) !== 0 ? { engine: reader.varint() } : {}),
  };

  if ((flags & FLAG_NODES) !== 0) {
    const count = reader.varint();
    if (count === 0) throw new RangeError('packed mesh function has no nodes');
    const nodes: VmNodeCode[] = [];
    for (let i = 0; i < count; i++) nodes.push({ ...readNode(reader), nodeId: i });
    const entry = nodes[0]!;
    const chaos = version === CHAOS_VERSION && (flags & FLAG_CHAOS) !== 0 ? readChaos(reader) : undefined;
    return {
      ...shared,
      code: entry.code,
      consts: entry.consts,
      blocks: entry.blocks,
      handlers: entry.handlers,
      nodes,
      ...(chaos === undefined ? {} : { chaos }),
    };
  }

  const code = readCode(reader);
  const consts = readConsts(reader);
  const blocks = readBlocks(reader) ?? [];
  const handlers = readHandlers(reader) ?? [];
  const chaos =
    version === CHAOS_VERSION && (flags & FLAG_CHAOS) !== 0 ? readChaos(reader) : undefined;
  return { ...shared, code, consts, blocks, handlers, ...(chaos === undefined ? {} : { chaos }) };
}

export function serializeProgram(program: VmProgram): Uint8Array {
  const writer = new ByteWriter();
  const version = program.functions.some((fn) => fn.chaos !== undefined && fn.chaos.length > 0)
    ? CHAOS_VERSION
    : LEGACY_VERSION;
  writer.u8(version);
  writer.varint(program.functions.length);
  for (const fn of program.functions) writeFunction(writer, fn);
  return writer.finish();
}

export function deserializeProgram(bytes: Uint8Array): VmProgram {
  const reader = new ByteReader(bytes);
  const version = reader.u8();
  if (version !== LEGACY_VERSION && version !== CHAOS_VERSION) {
    throw new RangeError(`packed format version ${String(version)} is not supported`);
  }
  const count = reader.varint();
  if (count > reader.remaining) throw new RangeError('packed function table is truncated');
  const functions: VmFunction[] = [];
  for (let i = 0; i < count; i++) functions.push(readFunction(reader, version));
  if (reader.remaining !== 0) throw new RangeError('packed payload has trailing bytes');
  return { functions };
}
