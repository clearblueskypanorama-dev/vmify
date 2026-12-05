import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { planDomainEncoding } from '../src/graph/loop-domain.js';
import { partitionModule } from '../src/graph/partition.js';
import type { BasicBlock, ConstantValue, IrOp, IrTerminator } from '../src/ir/types.js';
import { lowerProgram } from '../src/ir/lower.js';
import { createInvertiblePlan, oddInverse, runInvertibleDag } from '../src/runtime/chaos/invertible.js';
import { synthesizeChaosHopOrder } from '../src/runtime/chaos/index.js';
import { obfuscate } from '../src/index.js';
import { compilePresetModule } from '../src/pipeline/compile.js';
import type { MeshFunctionGraph, RegionNode } from '../src/graph/types.js';

function block(id: number, ops: IrOp[], terminator: IrTerminator): BasicBlock {
  return { id, loopDepth: 0, isHotLoop: false, ops, terminator };
}

/** Counts `AFFINE32`/`XOR_MASK` ops in an invertible-dag tail. */
function countCodecOps(prog: Uint8Array): number {
  const steps = prog[0]! | (prog[1]! << 8);
  let pc = 10;
  for (let step = 0; step < steps && pc < prog.length; step++) {
    const tag = prog[pc++]!;
    if (tag < 4) pc += 1;
    if (tag === 2) pc += 1;
  }
  if (pc + 6 > prog.length) return 0;
  const count = prog[pc]! | (prog[pc + 1]! << 8);
  pc += 6;
  let codecs = 0;
  for (let index = 0; index < count && pc < prog.length; index++) {
    const tag = prog[pc++]!;
    if (tag < 3) pc += 6;
    else if (tag === 3) {
      pc += 12;
      codecs += 1;
    } else if (tag === 4) {
      pc += 8;
      codecs += 1;
    } else {
      break;
    }
  }
  return codecs;
}

function regionNode(
  id: number,
  isHot: boolean,
  blocks: BasicBlock[],
  sourceBlockIds: number[],
  localCount: number,
): RegionNode {
  return {
    id,
    archetype: 'compute',
    archId: 'register',
    engineVariant: 0,
    isHot,
    blocks,
    sourceBlockIds,
    exceptions: [],
    slotLayout: Array.from({ length: localCount }, (_, index) => index),
  };
}

const CONSTANTS: ConstantValue[] = [
  { kind: 'number', value: 0 },
  { kind: 'number', value: 1 },
  { kind: 'number', value: 0 },
  { kind: 'number', value: 10 },
  { kind: 'number', value: 1 },
  { kind: 'number', value: 3 },
];

function accumulatorGraph(): MeshFunctionGraph {
  const entry = regionNode(
    0,
    false,
    [
      block(
        0,
        [
          { op: 'CONST', dst: 0, constIdx: 0 },
          { op: 'CONST', dst: 1, constIdx: 1 },
          { op: 'CONST', dst: 2, constIdx: 2 },
          { op: 'CONST', dst: 3, constIdx: 3 },
          { op: 'CONST', dst: 5, constIdx: 4 },
        ],
        { op: 'JMP', targetBlock: 3 },
      ),
      block(4, [], { op: 'RET', valSlot: 0 }),
    ],
    [0, 4],
    8,
  );
  const hot = regionNode(
    1,
    true,
    [
      block(
        3,
        [
          { op: 'ADD_I32', dst: 0, a: 0, b: 1 },
          { op: 'ADD_I32', dst: 2, a: 2, b: 5 },
          { op: 'LT', dst: 4, a: 2, b: 3 },
        ],
        { op: 'JMP_IF_FALSE', condSlot: 4, thenBlock: 4, elseBlock: 3 },
      ),
    ],
    [3],
    8,
  );
  return {
    fnId: 0,
    name: 'f',
    strict: true,
    isAsync: false,
    isArrow: false,
    paramCount: 1,
    totalParams: 1,
    localCount: 8,
    capturedCells: [],
    fixedSlots: new Set([0]),
    nodes: [entry, hot],
    edges: [
      {
        id: 0,
        fromNode: 0,
        fromLocalBlock: 0,
        toNode: 1,
        toLocalBlock: 0,
        hijackedOps: [],
        attachments: new Map(),
      },
      {
        id: 1,
        fromNode: 1,
        fromLocalBlock: 0,
        toNode: 0,
        toLocalBlock: 1,
        hijackedOps: [],
        attachments: new Map(),
      },
    ],
  };
}

describe('hot-loop domain encoding (V2-8d)', () => {
  it('encodes a live accumulator and its additive constant', () => {
    const fn = accumulatorGraph();
    const plan = planDomainEncoding(fn, fn.nodes[1]!, { seed: 3, constants: CONSTANTS });
    expect(plan).not.toBeNull();
    expect([...plan!.slots.keys()].sort()).toEqual([0, 1]);
    const spec = plan!.slots.get(0)!;
    expect(spec.mode).toBe('affine');
    expect(spec.factor & 1).toBe(1);

    const encode = plan!.encodeByBlock.get(3)!;
    expect(encode).toHaveLength(2);
    expect(encode.every((op) => op.op === 'AFFINE32')).toBe(true);
    const decode = plan!.decodeByEdge.get('0:4')!;
    expect(decode).toHaveLength(1);
    expect(decode[0]).toMatchObject({
      op: 'AFFINE32',
      dst: 0,
      a: 0,
      odd: oddInverse(spec.factor),
      add: 0,
    });
  });

  it('rewrites a constant multiply to IMUL32 and leaves the multiplier raw', () => {
    const fn = accumulatorGraph();
    const hot = fn.nodes[1]!;
    hot.blocks[0] = block(
      3,
      [
        { op: 'MUL_I32', dst: 0, a: 0, b: 1 },
        { op: 'LT', dst: 4, a: 2, b: 3 },
      ],
      { op: 'JMP_IF_FALSE', condSlot: 4, thenBlock: 4, elseBlock: 3 },
    );
    const plan = planDomainEncoding(fn, hot, { seed: 5, constants: CONSTANTS });
    expect(plan).not.toBeNull();
    expect(plan!.slots.has(0)).toBe(true);
    expect(plan!.slots.has(1)).toBe(false);
    expect(plan!.node.blocks[0]!.ops[0]!.op).toBe('IMUL32');
  });

  it('encodes an XOR accumulator while keeping the mask operand raw', () => {
    const fn = accumulatorGraph();
    const hot = fn.nodes[1]!;
    hot.blocks[0] = block(
      3,
      [
        { op: 'BIT_XOR', dst: 0, a: 0, b: 1 },
        { op: 'LT', dst: 4, a: 2, b: 3 },
      ],
      { op: 'JMP_IF_FALSE', condSlot: 4, thenBlock: 4, elseBlock: 3 },
    );
    const plan = planDomainEncoding(fn, hot, { seed: 5, constants: CONSTANTS });
    expect(plan).not.toBeNull();
    expect(plan!.slots.get(0)?.mode).toBe('xor');
    expect(plan!.slots.has(1)).toBe(false);
    const encode = plan!.encodeByBlock.get(3)!;
    expect(encode).toEqual([
      { op: 'XOR_MASK', dst: 0, a: 0, mask: plan!.slots.get(0)!.factor },
    ]);
  });

  it('round-trips affine and XOR codecs through the invertible edge tail', () => {
    const plan = createInvertiblePlan(7);
    const ops = [
      { op: 'AFFINE32' as const, dst: 2, a: 2, odd: 5, add: 0 },
      { op: 'XOR_MASK' as const, dst: 3, a: 3, mask: 0x12345678 },
      { op: 'AFFINE32' as const, dst: 4, a: 4, odd: oddInverse(5), add: 0 },
    ];
    const synth = synthesizeChaosHopOrder(
      4,
      6,
      [0, 1, 2, 3, 4, 5],
      0x1234,
      0x5678,
      9,
      plan,
      ops,
    );
    const slots = new Int32Array([0, 0, 7, 9, 35, 0]);
    const result = runInvertibleDag(slots, 0, synth.prog, plan).slots as Int32Array;
    expect(result[2]).toBe(35);
    expect(result[3]).toBe(9 ^ 0x12345678);
    expect(result[4]).toBe(7);
  });

  it('keeps hardened execution identical on a hot-loop accumulator', () => {
    const source = `
      function run(n) {
        let acc = 0;
        let i = 0;
        while (i < n) {
          acc = (acc + 3) | 0;
          i = (i + 1) | 0;
        }
        return acc;
      }
      globalThis.__encoded_hot_out = run(10);
    `;
    for (const preset of ['fast', 'balanced', 'hardened'] as const) {
      (globalThis as Record<string, unknown>).__encoded_hot_out = undefined;
      new Function(obfuscate(source, { preset, mode: 'full', seed: 3 }).code)();
      expect((globalThis as Record<string, unknown>).__encoded_hot_out, preset).toBe(30);
    }
  });

  it('finds an encodable hot node in a real partitioned function', () => {
    const source = `
      function run(n) {
        let acc = 0;
        let i = 0;
        while (i < n) {
          acc = (acc + 3) | 0;
          i = (i + 1) | 0;
        }
        return acc;
      }
      globalThis.__encoded_hot_out = run(10);
    `;
    const parsed = parseSync('hot.mjs', source, { sourceType: 'module', preserveParens: false });
    const module = lowerProgram(parsed.program, { sourceType: 'module' }).module;
    const graph = partitionModule(module, {
      seed: 3,
      nodeCount: 4,
      thermalPartition: true,
      engineCount: 6,
    });
    const plans = graph.functions.flatMap((fn) =>
      fn.nodes
        .filter((node) => node.isHot && node.id !== 0)
        .map((node) => planDomainEncoding(fn, node, { seed: 3, constants: graph.constants })),
    );
    expect(plans.some((plan) => plan !== null)).toBe(true);
  });

  it('runs encoded hot loops under a hooked Math.imul', () => {
    const source = `
      function run(n) {
        let acc = 0;
        let i = 0;
        while (i < n) {
          acc = (acc + 3) | 0;
          i = (i + 1) | 0;
        }
        return acc;
      }
      globalThis.__encoded_hot_out = run(10);
    `;
    const code = obfuscate(source, { preset: 'hardened', mode: 'full', seed: 3 }).code;
    const original = Math.imul;
    try {
      Math.imul = (() => {
        throw new Error('imul hooked');
      }) as typeof Math.imul;
      (globalThis as Record<string, unknown>).__encoded_hot_out = undefined;
      new Function(code)();
      expect((globalThis as Record<string, unknown>).__encoded_hot_out).toBe(30);
    } finally {
      Math.imul = original;
    }
  });

  it('serializes hot-loop codecs into a hardened chaos edge', () => {
    const source = `
      function run(n) {
        let acc = 0;
        let i = 0;
        while (i < n) {
          acc = (acc + 3) | 0;
          i = (i + 1) | 0;
        }
        return acc;
      }
      globalThis.__encoded_hot_out = run(10);
    `;
    const parsed = parseSync('hot.mjs', source, { sourceType: 'module', preserveParens: false });
    const module = lowerProgram(parsed.program, { sourceType: 'module' }).module;
    const compiled = compilePresetModule(module, { preset: 'hardened', seed: 3 });
    const codecs = compiled.program.functions.flatMap((fn) =>
      (fn.chaos ?? []).flatMap((edge) =>
        edge.hops.map((hop) => countCodecOps(hop.prog)),
      ),
    );
    expect(codecs.some((count) => count > 0)).toBe(true);
  });
});
