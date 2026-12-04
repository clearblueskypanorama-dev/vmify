import { describe, expect, it } from 'vitest';
import type { IrOp, IrTerminator } from '../src/ir/types.js';
import {
  buildRegisterPeepholePlan,
  countBlockReads,
  type MatchedSpan,
  type PeepholeBlock,
  type PeepholeScope,
  type RegisterPeepholePlan,
} from '../src/arch/register/peephole.js';

function block(
  ops: IrOp[],
  terminator: IrTerminator,
  isHotLoop = false,
): PeepholeBlock {
  return { id: 0, ops, terminator, isHotLoop };
}

function scope(
  blocks: PeepholeBlock[],
  constants: readonly number[] = [],
  scopeId = '0:0',
): PeepholeScope {
  return {
    scopeId,
    blocks,
    reads: countBlockReads(blocks),
    constNumber: (index) => constants[index],
  };
}

function spansOf(
  plan: RegisterPeepholePlan,
  scopeId = '0:0',
  blockId = 0,
): readonly MatchedSpan[] {
  return plan.spans.get(scopeId)?.get(blockId) ?? [];
}

describe('register peephole (V2-3a)', () => {
  it('fuses a LT tail into a JLT span that consumes the terminator', () => {
    const plan = buildRegisterPeepholePlan([
      scope([
        block([{ op: 'LT', dst: 2, a: 0, b: 1 }], {
          op: 'JMP_IF_FALSE',
          condSlot: 2,
          thenBlock: 1,
          elseBlock: 2,
        }),
      ]),
    ]);
    const spans = spansOf(plan);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({
      start: 0,
      length: 1,
      consumesTerminator: true,
      fusion: { kind: 'jlt', a: 0, b: 1, elseBlock: 2, thenBlock: 1 },
    });
  });

  it('requires a zero constant for JBITNZ and otherwise fuses JSEQ', () => {
    const ops: IrOp[] = [
      { op: 'BIT_AND', dst: 2, a: 0, b: 1 },
      { op: 'CONST', dst: 3, constIdx: 0 },
      { op: 'SEQ', dst: 4, a: 2, b: 3 },
    ];
    const term: IrTerminator = {
      op: 'JMP_IF_FALSE',
      condSlot: 4,
      thenBlock: 1,
      elseBlock: 2,
    };
    const zero = buildRegisterPeepholePlan([scope([block(ops, term)], [0])]);
    expect(spansOf(zero)[0]).toMatchObject({
      start: 0,
      length: 3,
      fusion: { kind: 'jbitnz', a: 0, b: 1 },
    });

    const nonZero = buildRegisterPeepholePlan([scope([block(ops, term)], [1])]);
    expect(spansOf(nonZero)[0]).toMatchObject({
      start: 2,
      length: 1,
      fusion: { kind: 'jseq', a: 2, b: 3 },
    });
  });

  it('only fuses ROTL when both shift constants sum to 32', () => {
    const make = (k1: number, k2: number): PeepholeScope =>
      scope(
        [
          block(
            [
              { op: 'CONST', dst: 0, constIdx: 0 },
              { op: 'CONST', dst: 1, constIdx: 1 },
              { op: 'SHL', dst: 2, a: 5, b: 0 },
              { op: 'USHR', dst: 3, a: 5, b: 1 },
              { op: 'BIT_OR', dst: 4, a: 2, b: 3 },
            ],
            { op: 'RET', valSlot: 4 },
          ),
        ],
        [k1, k2],
      );

    const valid = buildRegisterPeepholePlan([make(24, 8)]);
    expect(spansOf(valid)[0]).toMatchObject({
      start: 2,
      length: 3,
      fusion: { kind: 'rotl', dst: 4, from: 5, shiftSlot: 0 },
    });

    expect(spansOf(buildRegisterPeepholePlan([make(24, 9)]))).toHaveLength(0);
    expect(spansOf(buildRegisterPeepholePlan([make(0, 32)]))).toHaveLength(0);
  });

  it('gives static XOR_USHR priority over a dynamic window', () => {
    const plan = buildRegisterPeepholePlan(
      [
        scope([
          block(
            [
              { op: 'USHR', dst: 2, a: 0, b: 1 },
              { op: 'BIT_XOR', dst: 0, a: 0, b: 2 },
              { op: 'ADD_I32', dst: 3, a: 0, b: 1 },
              { op: 'SUB_I32', dst: 4, a: 3, b: 1 },
            ],
            { op: 'RET', valSlot: 4 },
            true,
          ),
        ]),
      ],
      { dynamicSuperops: true, seed: 7 },
    );
    const spans = spansOf(plan);
    expect(spans[0]).toMatchObject({ start: 0, length: 2, fusion: { kind: 'xor_ushr' } });
    expect(spans[1]).toMatchObject({ start: 2, length: 2, fusion: { kind: 'dynamic' } });
    for (let index = 1; index < spans.length; index++) {
      const previous = spans[index - 1]!;
      expect(previous.start + previous.length).toBeLessThanOrEqual(spans[index]!.start);
    }
  });

  it('mines dynamic windows only in hot blocks', () => {
    const hotOps: IrOp[] = [
      { op: 'CONST', dst: 0, constIdx: 0 },
      { op: 'CONST', dst: 1, constIdx: 1 },
      { op: 'ADD_I32', dst: 2, a: 1, b: 0 },
      { op: 'SUB_I32', dst: 3, a: 2, b: 1 },
      { op: 'BIT_OR', dst: 4, a: 3, b: 1 },
    ];
    const term: IrTerminator = { op: 'RET', valSlot: 4 };
    const hot = buildRegisterPeepholePlan(
      [scope([block(hotOps, term, true)])],
      { dynamicSuperops: true, seed: 7 },
    );
    expect(hot.superops).toHaveLength(1);
    expect(spansOf(hot)[0]).toMatchObject({ start: 2, length: 3, fusion: { kind: 'dynamic' } });

    const cold = buildRegisterPeepholePlan(
      [scope([block(hotOps, term, false)])],
      { dynamicSuperops: true, seed: 7 },
    );
    expect(cold.superops).toHaveLength(0);
    expect(spansOf(cold)).toHaveLength(0);
  });

  it('fuses the in-place ADD_I32 tail into ADD_JMP', () => {
    const plan = buildRegisterPeepholePlan([
      scope([
        block([{ op: 'ADD_I32', dst: 1, a: 1, b: 0 }], {
          op: 'JMP',
          targetBlock: 1,
        }),
      ]),
    ]);
    expect(spansOf(plan)[0]).toMatchObject({
      start: 0,
      length: 1,
      consumesTerminator: true,
      fusion: { kind: 'add_jmp', dst: 1, stepSlot: 0, targetBlock: 1 },
    });
  });

  it('allocates at most eight dynamic superops and is deterministic', () => {
    const binaries = [
      'ADD_I32',
      'SUB_I32',
      'MUL_I32',
      'BIT_AND',
      'BIT_OR',
      'BIT_XOR',
      'SHL',
      'SHR',
      'USHR',
    ] as const;
    const scopes = [
      ...binaries.map((name, index) =>
        scope(
          [
            block(
              [
                { op: name, dst: 2, a: 1, b: 0 },
                { op: 'MOV', dst: 3, src: 2 },
              ],
              { op: 'JMP', targetBlock: 1 },
              true,
            ),
          ],
          [],
          `0:${String(index)}`,
        ),
      ),
      scope(
        [
          block(
            [
              { op: 'MOV', dst: 2, src: 0 },
              { op: 'MOV', dst: 3, src: 2 },
            ],
            { op: 'JMP', targetBlock: 1 },
            true,
          ),
        ],
        [],
        `0:${String(binaries.length)}`,
      ),
    ];
    const first = buildRegisterPeepholePlan(scopes, { dynamicSuperops: true, seed: 11 });
    const second = buildRegisterPeepholePlan(scopes, { dynamicSuperops: true, seed: 11 });
    expect(first.superops).toHaveLength(8);
    expect(second).toEqual(first);
    let dynamicSpans = 0;
    for (let index = 0; index < scopes.length; index++) {
      dynamicSpans += spansOf(first, `0:${String(index)}`).length;
    }
    expect(dynamicSpans).toBe(8);
  });
});
