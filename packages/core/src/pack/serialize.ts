import { hasChaosEngine } from '../runtime/chaos/registry.js';
import type {
  VmBlockStart,
  VmChaosEdge,
  VmFunction,
  VmHandler,
  VmNodeCode,
  VmProgram,
} from '../runtime/types.js';
import {
  buildBlindedStringTable,
  decodePaletteStringBytes,
  decodeStringBytes,
  maskedPaletteStringBytes,
  maskedStringBytes,
  type StringBlindingMode,
  type StringPalette,
} from './blind.js';
import { ByteReader, ByteWriter } from './bytes.js';
import { xorStream } from './cipher.js';
import {
  FLAG_ARROW,
  FLAG_ASYNC,
  FLAG_CHAOS,
  FLAG_ENGINE,
  FLAG_EXPECTED_HASH,
  FLAG_ISA,
  FLAG_NODES,
  FLAG_ROOT_KEY,
  NODE_FLAG_DIGEST,
  NODE_FLAG_ENGINE,
  NODE_FLAG_PERMUTATION,
  NODE_FLAG_QUIESCENT,
  NODE_FLAG_ROLLING,
  NODE_FLAG_SEALED,
  TAG_BIGINT,
  TAG_BLINDED_STRING,
  TAG_BLINDED_STRING_WTF8,
  TAG_FALSE,
  TAG_NULL,
  TAG_NUMBER,
  TAG_PALETTE_STRING,
  TAG_REGEXP,
  TAG_STRING,
  TAG_TRUE,
  TAG_UNDEFINED,
  WIRE_VERSION,
} from './wire.js';

interface BlindedWriter {
  readonly table: ReadonlyMap<string, { readonly maskSeed: number }>;
  readonly mode: StringBlindingMode;
  /** Palette index records (`V2-8c` constRecord). */
  readonly palette?: StringPalette;
}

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

function writeConsts(
  writer: ByteWriter,
  consts: readonly unknown[],
  blinded: BlindedWriter | undefined,
): void {
  const palette = blinded?.palette;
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
      const entry = blinded?.table.get(value);
      if (palette !== undefined && entry !== undefined) {
        const bytes = maskedPaletteStringBytes(value, entry.maskSeed, palette);
        writer.u8(TAG_PALETTE_STRING);
        writer.u32(entry.maskSeed);
        writer.varint(bytes.length);
        for (const byte of bytes) writer.u8(byte);
      } else if (blinded !== undefined && entry !== undefined) {
        const bytes = maskedStringBytes(value, entry.maskSeed, blinded.mode);
        writer.u8(blinded.mode === 'utf16' ? TAG_BLINDED_STRING : TAG_BLINDED_STRING_WTF8);
        writer.u32(entry.maskSeed);
        writer.varint(bytes.length);
        for (const byte of bytes) writer.u8(byte);
      } else {
        writer.u8(TAG_STRING);
        writer.utf16(value);
      }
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

function readConsts(reader: ByteReader, palette: string | undefined): unknown[] {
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
      case TAG_BLINDED_STRING: {
        const maskSeed = reader.u32();
        const length = reader.varint();
        if (length > reader.remaining) throw new RangeError('packed blinded string is truncated');
        const bytes = new Uint8Array(length);
        for (let index = 0; index < length; index++) bytes[index] = reader.u8();
        consts.push(decodeStringBytes(xorStream(bytes, maskSeed), 'utf16'));
        break;
      }
      case TAG_BLINDED_STRING_WTF8: {
        const maskSeed = reader.u32();
        const length = reader.varint();
        if (length > reader.remaining) throw new RangeError('packed blinded string is truncated');
        const bytes = new Uint8Array(length);
        for (let index = 0; index < length; index++) bytes[index] = reader.u8();
        consts.push(decodeStringBytes(xorStream(bytes, maskSeed), 'wtf8'));
        break;
      }
      case TAG_PALETTE_STRING: {
        if (palette === undefined) {
          throw new RangeError('packed palette string requires a palette');
        }
        const maskSeed = reader.u32();
        const length = reader.varint();
        if (length > reader.remaining) throw new RangeError('packed palette string is truncated');
        const bytes = new Uint8Array(length);
        for (let index = 0; index < length; index++) bytes[index] = reader.u8();
        consts.push(decodePaletteStringBytes(xorStream(bytes, maskSeed), palette));
        break;
      }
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

function writeNode(
  writer: ByteWriter,
  node: VmNodeCode,
  blinded: BlindedWriter | undefined,
  omitDigest: boolean,
): void {
  writeCode(writer, node.code);
  writeConsts(writer, node.consts, blinded);
  writeBlocks(writer, node.blocks);
  writeHandlers(writer, node.handlers);
  const writeDigest = node.digest !== undefined && omitDigest !== true;
  let flags = 0;
  if (node.engine !== undefined) flags |= NODE_FLAG_ENGINE;
  if (node.permutation !== undefined) flags |= NODE_FLAG_PERMUTATION;
  if (writeDigest) flags |= NODE_FLAG_DIGEST;
  if (node.sealed === true) flags |= NODE_FLAG_SEALED;
  if (node.rolling === true) flags |= NODE_FLAG_ROLLING;
  if (node.quiescentSlots !== undefined) flags |= NODE_FLAG_QUIESCENT;
  writer.u8(flags);
  if (node.engine !== undefined) writer.varint(node.engine);
  if (node.permutation !== undefined) {
    writer.varint(node.permutation.length);
    for (const slot of node.permutation) writer.varint(slot);
  }
  if (writeDigest) writer.varint(node.digest!);
  if (node.quiescentSlots !== undefined) {
    writer.varint(node.quiescentSlots.length);
    for (const slot of node.quiescentSlots) writer.varint(slot);
  }
}

function readNode(reader: ByteReader, palette: string | undefined): VmNodeCode {
  const code = readCode(reader);
  const consts = readConsts(reader, palette);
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
  let quiescentSlots: number[] | undefined;
  if ((flags & NODE_FLAG_QUIESCENT) !== 0) {
    const length = reader.varint();
    if (length > reader.remaining) throw new RangeError('packed quiescent list is truncated');
    quiescentSlots = [];
    for (let i = 0; i < length; i++) quiescentSlots.push(reader.varint());
  }
  return {
    nodeId: 0,
    code,
    consts,
    blocks,
    handlers,
    ...(engine === undefined ? {} : { engine }),
    ...(permutation === undefined ? {} : { permutation }),
    ...(digest === undefined ? {} : { digest }),
    ...((flags & NODE_FLAG_SEALED) === 0 ? {} : { sealed: true }),
    ...((flags & NODE_FLAG_ROLLING) === 0 ? {} : { rolling: true }),
    ...(quiescentSlots === undefined ? {} : { quiescentSlots }),
  };
}

function writeChaos(
  writer: ByteWriter,
  chaos: readonly VmChaosEdge[],
  withKeys: boolean,
): void {
  writer.varint(chaos.length);
  for (const edge of chaos) {
    writer.varint(edge.hops.length);
    for (const hop of edge.hops) {
      writer.u8(hop.engine);
      writer.varint(hop.ticket);
      if (withKeys) writer.varint(hop.key ?? 0);
      writer.varint(hop.prog.length);
      for (const byte of hop.prog) writer.u8(byte);
    }
  }
}

function readChaos(reader: ByteReader, withKeys: boolean): VmChaosEdge[] {
  const edgeCount = reader.varint();
  if (edgeCount > reader.remaining) throw new RangeError('packed chaos table is truncated');
  const edges: VmChaosEdge[] = [];
  for (let i = 0; i < edgeCount; i++) {
    const hopCount = reader.varint();
    if (hopCount > reader.remaining) throw new RangeError('packed chaos edge is truncated');
    const hops = [];
    for (let j = 0; j < hopCount; j++) {
      const engine = reader.u8();
      if (!hasChaosEngine(engine)) {
        throw new RangeError(`packed chaos engine ${String(engine)} is not supported`);
      }
      const ticket = reader.varint();
      const key = withKeys ? reader.varint() : undefined;
      const length = reader.varint();
      if (length > reader.remaining) throw new RangeError('packed chaos program is truncated');
      const prog = new Uint8Array(length);
      for (let k = 0; k < length; k++) prog[k] = reader.u8();
      hops.push({ engine, ticket, ...(key === undefined ? {} : { key }), prog });
    }
    edges.push({ hops });
  }
  return edges;
}

function writeFunction(
  writer: ByteWriter,
  fn: VmFunction,
  blinded: BlindedWriter | undefined,
  omitDigest: boolean,
): void {
  writer.varint(fn.slotCount);
  writer.varint(fn.paramCount);
  writer.varint(fn.capturedSlots.length);
  for (const slot of fn.capturedSlots) writer.varint(slot);

  const hasNodes = fn.nodes !== undefined && fn.nodes.length > 0;
  const hasChaos = fn.chaos !== undefined && fn.chaos.length > 0;
  const writeExpected = fn.expectedHash !== undefined && omitDigest !== true;
  let flags = 0;
  if (fn.isAsync === true) flags |= FLAG_ASYNC;
  if (fn.isArrow === true) flags |= FLAG_ARROW;
  if (hasNodes) flags |= FLAG_NODES;
  if (fn.engine !== undefined) flags |= FLAG_ENGINE;
  if (hasChaos) flags |= FLAG_CHAOS;
  if (fn.physical === true) flags |= FLAG_ISA;
  if (fn.rootKey !== undefined) flags |= FLAG_ROOT_KEY;
  if (writeExpected) flags |= FLAG_EXPECTED_HASH;
  writer.u8(flags);
  if (fn.engine !== undefined) writer.varint(fn.engine);
  if (fn.rootKey !== undefined) writer.varint(fn.rootKey);
  if (writeExpected) writer.varint(fn.expectedHash!);

  if (hasNodes) {
    writer.varint(fn.nodes!.length);
    for (const node of fn.nodes!) writeNode(writer, node, blinded, omitDigest);
  } else {
    writeCode(writer, fn.code);
    writeConsts(writer, fn.consts, blinded);
    writeBlocks(writer, fn.blocks);
    writeHandlers(writer, fn.handlers);
  }
  if (hasChaos) writeChaos(writer, fn.chaos!, fn.rootKey !== undefined);
}

function readFunction(reader: ByteReader, palette: string | undefined): VmFunction {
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
    ...((flags & FLAG_ROOT_KEY) !== 0 ? { rootKey: reader.varint() } : {}),
    ...((flags & FLAG_EXPECTED_HASH) !== 0 ? { expectedHash: reader.varint() } : {}),
    ...((flags & FLAG_ISA) !== 0 ? { physical: true } : {}),
  };

  if ((flags & FLAG_NODES) !== 0) {
    const count = reader.varint();
    if (count === 0) throw new RangeError('packed mesh function has no nodes');
    const nodes: VmNodeCode[] = [];
    for (let i = 0; i < count; i++) nodes.push({ ...readNode(reader, palette), nodeId: i });
    const entry = nodes[0]!;
    const chaos = (flags & FLAG_CHAOS) !== 0 ? readChaos(reader, (flags & FLAG_ROOT_KEY) !== 0) : undefined;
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
  const consts = readConsts(reader, palette);
  const blocks = readBlocks(reader) ?? [];
  const handlers = readHandlers(reader) ?? [];
  const chaos = (flags & FLAG_CHAOS) !== 0 ? readChaos(reader, (flags & FLAG_ROOT_KEY) !== 0) : undefined;
  return { ...shared, code, consts, blocks, handlers, ...(chaos === undefined ? {} : { chaos }) };
}

export interface SerializeOptions {
  readonly seed?: number;
  /** Mask string constants (`M3.1`); omit for plaintext tags. */
  readonly stringBlinding?: StringBlindingMode;
  /** Palette index records for strings (`V2-8c` constRecord). */
  readonly palette?: StringPalette;
  /** Drop `o.d` and `fn.eh` from the wire (`V2-8c` c-3 `degrade`). */
  readonly omitDigest?: boolean;
}

export interface DeserializeOptions {
  /** Palette chars used by `TAG_PALETTE_STRING` records (`V2-8c`). */
  readonly palette?: string;
}

export function serializeProgram(
  program: VmProgram,
  options: SerializeOptions = {},
): Uint8Array {
  const blinded: BlindedWriter | undefined =
    options.stringBlinding === undefined && options.palette === undefined
      ? undefined
      : {
          table: buildBlindedStringTable(program, options.seed ?? 0),
          mode: options.stringBlinding ?? 'utf16',
          ...(options.palette === undefined ? {} : { palette: options.palette }),
        };
  const writer = new ByteWriter();
  writer.u8(WIRE_VERSION);
  writer.varint(program.functions.length);
  for (const fn of program.functions) {
    writeFunction(writer, fn, blinded, options.omitDigest === true);
  }
  return writer.finish();
}

export function deserializeProgram(
  bytes: Uint8Array,
  options: DeserializeOptions = {},
): VmProgram {
  const reader = new ByteReader(bytes);
  const version = reader.u8();
  if (version !== WIRE_VERSION) {
    throw new RangeError(`packed format version ${String(version)} is not supported`);
  }
  const count = reader.varint();
  if (count > reader.remaining) throw new RangeError('packed function table is truncated');
  const functions: VmFunction[] = [];
  for (let i = 0; i < count; i++) functions.push(readFunction(reader, options.palette));
  if (reader.remaining !== 0) throw new RangeError('packed payload has trailing bytes');
  return { functions };
}
