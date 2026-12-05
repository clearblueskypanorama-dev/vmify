import { describe, expect, it } from 'vitest';
import type { BasicBlock, FunctionIR } from '../src/ir/types.js';
import { validateIrFunction } from '../src/ir/validate.js';

/**
 * `V2-7.1` IR definite assignment. The bytecode checker sees one node at a
 * time, so the interesting cases are writes and reads that land in different
 * blocks of the same frame.
 */

function block(
  id: number,
  ops: BasicBlock['ops'],
  terminator: BasicBlock['terminator'],
): BasicBlock {
  return { id, loopDepth: 0, isHotLoop: false, ops, terminator };
}

function fn(blocks: readonly BasicBlock[], exceptions: FunctionIR['exceptions'] = []): FunctionIR {
  return {
    id: 1,
    name: 'fixture',
    strict: true,
    isAsync: false,
    isArrow: false,
    usesArguments: false,
    isMappedArguments: false,
    paramCount: 0,
    totalParams: 0,
    localCount: 8,
    capturedCells: [],
    blocks: [...blocks],
    exceptions: [...exceptions],
  };
}

describe('IR definite assignment (V2-7.1)', () => {
  it('flags a read in one block that the other branch never defines', () => {
    const issues = validateIrFunction(
      fn([
        block(
          0,
          [{ op: 'CONST', dst: 0, constIdx: 0 }],
          { op: 'JMP_IF_FALSE', condSlot: 0, thenBlock: 1, elseBlock: 2 },
        ),
        block(
          1,
          [{ op: 'CONST', dst: 1, constIdx: 0 }],
          { op: 'JMP', targetBlock: 3 },
        ),
        block(
          2,
          [{ op: 'CONST', dst: 2, constIdx: 0 }],
          { op: 'JMP', targetBlock: 3 },
        ),
        block(3, [], { op: 'RET', valSlot: 1 }),
      ]),
    );
    expect(issues).toEqual([
      {
        fnId: 1,
        blockId: 3,
        opIndex: -1,
        code: 'slot_read_before_write',
        message: 'slot 1 is read before a dominating write',
      },
    ]);
  });

  it('accepts a slot written on every path before the join', () => {
    const issues = validateIrFunction(
      fn([
        block(
          0,
          [{ op: 'CONST', dst: 0, constIdx: 0 }],
          { op: 'JMP_IF_FALSE', condSlot: 0, thenBlock: 1, elseBlock: 2 },
        ),
        block(
          1,
          [{ op: 'CONST', dst: 1, constIdx: 0 }],
          { op: 'JMP', targetBlock: 3 },
        ),
        block(
          2,
          [{ op: 'CONST', dst: 1, constIdx: 0 }],
          { op: 'JMP', targetBlock: 3 },
        ),
        block(3, [], { op: 'RET', valSlot: 1 }),
      ]),
    );
    expect(issues).toEqual([]);
  });

  it('seeds a catch block from the try entry and the catch slot', () => {
    const issues = validateIrFunction(
      fn(
        [
          block(
            0,
            [{ op: 'CONST', dst: 0, constIdx: 0 }],
            { op: 'JMP', targetBlock: 1 },
          ),
          block(
            1,
            [{ op: 'CONST', dst: 2, constIdx: 0 }],
            { op: 'RET', valSlot: 2 },
          ),
          block(
            3,
            [
              { op: 'MOV', dst: 3, src: 0 },
              { op: 'MOV', dst: 4, src: 1 },
            ],
            { op: 'RET', valSlot: 4 },
          ),
        ],
        [{ tryStartBlock: 1, tryEndBlock: 1, catchBlock: 3, catchSlot: 1, finallyBlock: null }],
      ),
    );
    expect(issues).toEqual([]);
  });

  it('reports a catch read that neither the try entry nor the catch slot defines', () => {
    const issues = validateIrFunction(
      fn(
        [
          block(0, [], { op: 'JMP', targetBlock: 1 }),
          block(
            1,
            [{ op: 'CONST', dst: 0, constIdx: 0 }],
            { op: 'RET', valSlot: 0 },
          ),
          block(
            2,
            [{ op: 'MOV', dst: 3, src: 5 }],
            { op: 'RET', valSlot: 3 },
          ),
        ],
        [{ tryStartBlock: 1, tryEndBlock: 1, catchBlock: 2, catchSlot: 1, finallyBlock: null }],
      ),
    );
    expect(issues.map((issue) => [issue.blockId, issue.opIndex])).toEqual([[2, 0]]);
  });
});
