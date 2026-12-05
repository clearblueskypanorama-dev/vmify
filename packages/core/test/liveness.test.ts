import { describe, expect, it } from 'vitest';
import { analyzeLiveness } from '../src/graph/liveness.js';
import type { BasicBlock, ConstantValue, IrOp, IrTerminator } from '../src/ir/types.js';

function block(
  id: number,
  ops: IrOp[],
  terminator: IrTerminator = { op: 'JMP', targetBlock: id + 1 },
): BasicBlock {
  return { id, loopDepth: 0, isHotLoop: false, ops, terminator };
}

function int(value: number): ConstantValue {
  return { kind: 'number', value };
}

describe('graph/liveness (V2-8d)', () => {
  it('tracks def-use, live ranges and folded Int32 constants', () => {
    const blocks = [
      block(0, [
        { op: 'CONST', dst: 0, constIdx: 0 },
        { op: 'ADD_I32', dst: 1, a: 0, b: 0 },
      ]),
      block(1, [{ op: 'BIT_XOR', dst: 2, a: 1, b: 0 }], { op: 'RET', valSlot: 2 }),
    ];
    const analysis = analyzeLiveness(blocks, { moduleConstants: [int(1)] });

    expect(analysis.blocks.get(0)!.liveIn).toEqual(new Set());
    expect(analysis.blocks.get(0)!.liveOut).toEqual(new Set([0, 1]));
    expect(analysis.blocks.get(1)!.liveIn).toEqual(new Set([0, 1]));
    expect(analysis.blocks.get(1)!.liveOut).toEqual(new Set());

    expect(analysis.defs.get(0)).toEqual([{ blockId: 0, opIndex: 0 }]);
    expect(analysis.uses.get(0)).toEqual([
      { blockId: 0, opIndex: 1 },
      { blockId: 1, opIndex: 0 },
    ]);
    expect(analysis.uses.get(2)).toEqual([{ blockId: 1, opIndex: -1 }]);

    expect(analysis.int32Slots).toEqual(new Set([0, 1, 2]));
    expect(analysis.constants).toEqual(new Map([[0, 1], [1, 2], [2, 3]]));
  });

  it('drops Int32 facts across a join with an unknown definition', () => {
    const blocks = [
      block(0, [], { op: 'JMP_IF_FALSE', condSlot: 8, thenBlock: 1, elseBlock: 2 }),
      block(1, [{ op: 'CONST', dst: 5, constIdx: 0 }], { op: 'JMP', targetBlock: 3 }),
      block(2, [{ op: 'MOV', dst: 5, src: 6 }], { op: 'JMP', targetBlock: 3 }),
      block(3, [{ op: 'ADD_I32', dst: 7, a: 5, b: 5 }], { op: 'RET', valSlot: 7 }),
    ];
    const analysis = analyzeLiveness(blocks, { moduleConstants: [int(7)] });

    expect(analysis.constants.has(5)).toBe(false);
    expect(analysis.int32Slots.has(5)).toBe(false);
    expect(analysis.int32Slots.has(7)).toBe(false);
    expect(analysis.blocks.get(3)!.liveIn).toEqual(new Set([5]));
  });

  it('keeps a constant when every reaching definition agrees', () => {
    const blocks = [
      block(0, [], { op: 'JMP_IF_FALSE', condSlot: 8, thenBlock: 1, elseBlock: 2 }),
      block(1, [{ op: 'CONST', dst: 5, constIdx: 0 }], { op: 'JMP', targetBlock: 3 }),
      block(2, [{ op: 'CONST', dst: 5, constIdx: 0 }], { op: 'JMP', targetBlock: 3 }),
      block(3, [{ op: 'IMUL32', dst: 6, a: 5, b: 5 }], { op: 'RET', valSlot: 6 }),
    ];
    const analysis = analyzeLiveness(blocks, { moduleConstants: [int(9)] });

    expect(analysis.constants.get(5)).toBe(9);
    expect(analysis.constants.get(6)).toBe(81);
    expect(analysis.int32Slots.has(6)).toBe(true);
  });

  it('rejects -0 and non-integer constants', () => {
    const blocks = [
      block(0, [
        { op: 'CONST', dst: 0, constIdx: 0 },
        { op: 'CONST', dst: 1, constIdx: 1 },
      ], { op: 'RET', valSlot: 0 }),
    ];
    const analysis = analyzeLiveness(blocks, {
      moduleConstants: [
        { kind: 'number', value: -0 },
        { kind: 'number', value: 1.5 },
      ],
    });

    expect(analysis.int32Slots.has(0)).toBe(false);
    expect(analysis.int32Slots.has(1)).toBe(false);
    expect(analysis.constants.size).toBe(0);
  });

  it('resolves cross-node jump targets through the caller', () => {
    const blocks = [
      block(0, [{ op: 'CONST', dst: 3, constIdx: 0 }], { op: 'MESH_JUMP', targetNodeId: 1, targetBlock: 42 }),
      block(1, [{ op: 'ADD_I32', dst: 4, a: 3, b: 3 }], { op: 'RET', valSlot: 4 }),
    ];
    const analysis = analyzeLiveness(blocks, {
      moduleConstants: [int(4)],
      resolveTarget: (target) => (target === 42 ? 1 : undefined),
    });

    expect(analysis.blocks.get(0)!.liveOut).toEqual(new Set([3]));
    expect(analysis.int32Slots.has(4)).toBe(true);
    expect(analysis.constants.get(4)).toBe(8);
  });
});
