import { describe, expect, it } from 'vitest';
import { base64Encode, xorStream } from '../src/pack/index.js';
import { deserializeProgram, serializeProgram } from '../src/pack/serialize.js';
import { createRuntimeBuildSession, printProgram } from '../src/js-ast/index.js';
import { unpackHelper } from '../src/runtime/codegen/unpack.js';
import type { VmFunction, VmHandler, VmNodeCode, VmProgram } from '../src/runtime/types.js';

/**
 * Fixed v6 wire vector (`docs/IR.md` §4.10). The bytes are pinned so a writer
 * change cannot silently pass through the reference reader, and both readers
 * are checked against the same bytes. Keep this fixture in step with the
 * documented field order and flag bits.
 */
const WIRE_VECTOR_HEX =
  '060205020201031f0102030102030c0001020304000000000000008004000000000000f87f' +
  '04000000000000f07f04000000000000f0ff040000000000000c4005036180b003620603' +
  '3132330702782b026769020000010502000307000002050905020f0103000201effdb6f5' +
  '0d01090000000100020200070301020302ffffffff0f0001018486880801ff0100000802' +
  '0204050203050178010000010001020100';

const KEY = 0x51e55;

const entryCode = new Uint16Array([0x0001, 0x0002, 0x0003]);
const entryConsts = [
  undefined,
  null,
  false,
  true,
  -0,
  NaN,
  Infinity,
  -Infinity,
  3.5,
  'a\uD800b',
  123n,
  /x+/gi,
];

const node0: VmNodeCode = {
  nodeId: 0,
  code: entryCode,
  consts: entryConsts,
  blocks: [
    { id: 0, offset: 0 },
    { id: 1, offset: 5 },
  ],
  handlers: [
    { tryStart: 0, tryEnd: 3, catchOffset: 7, catchSlot: null },
    { tryStart: 2, tryEnd: 5, catchOffset: 9, catchSlot: 4, catchNode: 1 },
  ],
  engine: 1,
  permutation: [0, 2, 1],
  digest: 0xdeadbeef,
  sealed: true,
};

const node1: VmNodeCode = {
  nodeId: 1,
  code: new Uint16Array([0x0009]),
  consts: [],
  blocks: [],
  handlers: [],
  engine: 0,
};

const PROGRAM: VmProgram = {
  functions: [
    {
      code: entryCode,
      consts: entryConsts,
      slotCount: 5,
      paramCount: 2,
      capturedSlots: [1, 3],
      blocks: node0.blocks,
      handlers: node0.handlers,
      nodes: [node0, node1],
      engine: 1,
      isAsync: true,
      isArrow: true,
      chaos: [
        {
          hops: [
            { engine: 0, ticket: 7, prog: new Uint8Array([1, 2, 3]) },
            { engine: 2, ticket: 0xffffffff, prog: new Uint8Array([]) },
          ],
        },
        {
          hops: [{ engine: 1, ticket: 0x01020304, prog: new Uint8Array([255]) }],
        },
      ],
    },
    {
      code: new Uint16Array([0x0004, 0x0005]),
      consts: [true, 'x'],
      slotCount: 1,
      paramCount: 0,
      capturedSlots: [],
      blocks: [{ id: 0, offset: 0 }],
      handlers: [{ tryStart: 0, tryEnd: 1, catchOffset: 2, catchSlot: 0 }],
      engine: 2,
      isAsync: false,
      isArrow: false,
    },
  ],
};

interface EmittedNode {
  c: Uint16Array;
  k: unknown[];
  b?: [number, number][];
  h?: number[][];
  e?: number;
  y?: number[];
  d?: number;
  l?: 1;
}

interface EmittedFunction {
  s: number;
  p: number;
  u?: number[];
  a?: 1;
  w?: 1;
  e?: number;
  c: Uint16Array;
  k: unknown[];
  b?: [number, number][];
  h?: number[][];
  n?: EmittedNode[];
  x?: [number, number, Uint8Array][][];
}

function fromHex(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

function canonConst(value: unknown): unknown {
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN';
    if (Object.is(value, -0)) return '-0';
    if (value === Infinity) return 'Infinity';
    if (value === -Infinity) return '-Infinity';
    return value;
  }
  if (typeof value === 'bigint') return `${value}n`;
  if (value instanceof RegExp) return `/${value.source}/${value.flags}`;
  return value;
}

function tsHandler(handler: VmHandler): unknown[] {
  return [
    handler.tryStart,
    handler.tryEnd,
    handler.catchOffset,
    handler.catchSlot,
    handler.catchNode ?? null,
  ];
}

function emittedHandler(handler: number[]): unknown[] {
  return [
    handler[0],
    handler[1],
    handler[2],
    handler[3]! < 0 ? null : handler[3],
    handler.length > 4 ? handler[4] : null,
  ];
}

function tsNode(node: VmNodeCode): unknown {
  return {
    c: [...node.code],
    k: node.consts.map(canonConst),
    b: node.blocks.length > 0 ? node.blocks.map((block) => [block.id, block.offset]) : null,
    h: node.handlers.length > 0 ? node.handlers.map(tsHandler) : null,
    e: node.engine ?? null,
    y: node.permutation ?? null,
    d: node.digest ?? null,
    l: node.sealed === true ? 1 : 0,
  };
}

function emittedNode(node: EmittedNode): unknown {
  return {
    c: [...node.c],
    k: node.k.map(canonConst),
    b: node.b ?? null,
    h: node.h?.map(emittedHandler) ?? null,
    e: node.e ?? null,
    y: node.y ?? null,
    d: node.d ?? null,
    l: node.l === 1 ? 1 : 0,
  };
}

/** Reference-reader shape normalized to the same fields the emitted reader yields. */
function canonicalTs(fn: VmFunction): unknown {
  return {
    s: fn.slotCount,
    p: fn.paramCount,
    u: [...fn.capturedSlots],
    a: fn.isAsync === true ? 1 : 0,
    w: fn.isArrow === true ? 1 : 0,
    e: fn.engine ?? null,
    c: [...fn.code],
    k: fn.consts.map(canonConst),
    b: fn.blocks !== undefined && fn.blocks.length > 0
      ? fn.blocks.map((block) => [block.id, block.offset])
      : null,
    h: fn.handlers !== undefined && fn.handlers.length > 0 ? fn.handlers.map(tsHandler) : null,
    n: fn.nodes?.map(tsNode) ?? null,
    x:
      fn.chaos?.map((edge) =>
        edge.hops.map((hop) => [hop.engine, hop.ticket, [...hop.prog]]),
      ) ?? null,
  };
}

/** Emitted-reader shape normalized to the reference-reader fields. */
function canonicalEmitted(fn: EmittedFunction): unknown {
  return {
    s: fn.s,
    p: fn.p,
    u: fn.u ?? [],
    a: fn.a ?? 0,
    w: fn.w ?? 0,
    e: fn.e ?? null,
    c: [...fn.c],
    k: fn.k.map(canonConst),
    b: fn.b ?? null,
    h: fn.h?.map(emittedHandler) ?? null,
    n: fn.n?.map(emittedNode) ?? null,
    x: fn.x?.map((edge) => edge.map((hop) => [hop[0], hop[1], [...hop[2]]])) ?? null,
  };
}

function emittedDecoder(): (payload: string, key: number) => EmittedFunction[] {
  const session = createRuntimeBuildSession({ seed: 1 });
  const decoder = session.context.useHelper(
    unpackHelper({ compressed: false, chaos: true, nodePool: true }),
  );
  const code = printProgram(session.topStatements(), session.arena);
  const name = session.arena.nameOf(decoder);
  return new Function(`${code}\nreturn ${name};`)() as (
    payload: string,
    key: number,
  ) => EmittedFunction[];
}

describe('v6 wire vector', () => {
  it('writes the pinned byte stream', () => {
    expect(Buffer.from(serializeProgram(PROGRAM)).toString('hex')).toBe(WIRE_VECTOR_HEX);
  });

  it('reads the pinned stream with the reference reader', () => {
    const restored = deserializeProgram(fromHex(WIRE_VECTOR_HEX));
    expect(restored).toEqual(PROGRAM);
    expect(Object.is(restored.functions[0]!.consts[4], -0)).toBe(true);
  });

  it('reads the pinned stream with the emitted decoder', () => {
    const raw = fromHex(WIRE_VECTOR_HEX);
    const payload = base64Encode(xorStream(raw, KEY));
    const decoded = emittedDecoder()(payload, KEY);

    expect(decoded.map(canonicalEmitted)).toEqual(
      deserializeProgram(raw).functions.map(canonicalTs),
    );
  });
});
