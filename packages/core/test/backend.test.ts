import { describe, expect, it } from 'vitest';
import { compileModule, UnsupportedIrError } from '../src/backends/register.js';
import type { BasicBlock, ConstantValue, FunctionIR, ModuleIR } from '../src/ir/types.js';
import { runtime } from '../src/index.js';

function makeFunction(partial: Partial<FunctionIR> & { id: number; blocks: BasicBlock[] }): FunctionIR {
  return {
    name: `fn${String(partial.id)}`,
    strict: false,
    isAsync: false,
    isArrow: false,
    usesArguments: false,
    isMappedArguments: false,
    paramCount: 0,
    totalParams: 0,
    localCount: 8,
    capturedCells: [],
    exceptions: [],
    ...partial,
  };
}

function makeModule(constants: ConstantValue[], functions: FunctionIR[]): ModuleIR {
  return { sourceType: 'script', strict: false, constants, functions };
}

function ret(slot: number): BasicBlock['terminator'] {
  return { op: 'RET', valSlot: slot };
}

describe('register backend v0', () => {
  it('emits a constant return', () => {
    const program = compileModule(
      makeModule([{ kind: 'number', value: 7 }], [
        makeFunction({
          id: 0,
          blocks: [{ id: 0, loopDepth: 0, isHotLoop: false, ops: [{ op: 'CONST', dst: 0, constIdx: 0 }], terminator: ret(0) }],
        }),
      ]),
    );
    expect(runtime.runVm(program, 0)).toBe(7);
  });

  it('reads parameters and applies arithmetic', () => {
    const program = compileModule(
      makeModule([{ kind: 'number', value: 1 }], [
        makeFunction({
          id: 0,
          totalParams: 2,
          localCount: 4,
          blocks: [
            {
              id: 0,
              loopDepth: 0,
              isHotLoop: false,
              ops: [
                { op: 'CONST', dst: 2, constIdx: 0 },
                { op: 'ADD_ANY', dst: 3, a: 0, b: 1 },
                { op: 'ADD_ANY', dst: 3, a: 3, b: 2 },
              ],
              terminator: ret(3),
            },
          ],
        }),
      ]),
    );
    expect(runtime.runVm(program, 0, [20, 21])).toBe(42);
  });

  it('lays out branches across blocks', () => {
    const program = compileModule(
      makeModule(
        [
          { kind: 'number', value: 1 },
          { kind: 'number', value: 2 },
        ],
        [
          makeFunction({
            id: 0,
            totalParams: 2,
            localCount: 4,
            blocks: [
              {
                id: 0,
                loopDepth: 0,
                isHotLoop: false,
                ops: [{ op: 'LT', dst: 2, a: 0, b: 1 }],
                terminator: { op: 'JMP_IF_FALSE', condSlot: 2, thenBlock: 1, elseBlock: 2 },
              },
              {
                id: 1,
                loopDepth: 0,
                isHotLoop: false,
                ops: [{ op: 'CONST', dst: 3, constIdx: 0 }],
                terminator: ret(3),
              },
              {
                id: 2,
                loopDepth: 0,
                isHotLoop: false,
                ops: [{ op: 'CONST', dst: 3, constIdx: 1 }],
                terminator: ret(3),
              },
            ],
          }),
        ],
      ),
    );
    expect(runtime.runVm(program, 0, [1, 2])).toBe(1);
    expect(runtime.runVm(program, 0, [2, 1])).toBe(2);
  });

  it('reads and writes globals with the function strictness', () => {
    const strictProgram = compileModule(
      makeModule([{ kind: 'string', value: 'fresh' }, { kind: 'number', value: 1 }], [
        makeFunction({
          id: 0,
          strict: true,
          blocks: [
            {
              id: 0,
              loopDepth: 0,
              isHotLoop: false,
              ops: [
                { op: 'CONST', dst: 0, constIdx: 1 },
                { op: 'STORE_GLOBAL', nameConstIdx: 0, src: 0 },
              ],
              terminator: ret(0),
            },
          ],
        }),
      ]),
    );
    const strictGlobals: Record<string, unknown> = {};
    expect(() => runtime.runVm(strictProgram, 0, [], { globals: strictGlobals })).toThrow(
      ReferenceError,
    );
    expect('fresh' in strictGlobals).toBe(false);

    const sloppyProgram = compileModule(
      makeModule([{ kind: 'string', value: 'fresh' }, { kind: 'number', value: 1 }], [
        makeFunction({
          id: 0,
          strict: false,
          blocks: [
            {
              id: 0,
              loopDepth: 0,
              isHotLoop: false,
              ops: [
                { op: 'CONST', dst: 0, constIdx: 1 },
                { op: 'STORE_GLOBAL', nameConstIdx: 0, src: 0 },
              ],
              terminator: ret(0),
            },
          ],
        }),
      ]),
    );
    const sloppyGlobals: Record<string, unknown> = {};
    runtime.runVm(sloppyProgram, 0, [], { globals: sloppyGlobals });
    expect(sloppyGlobals.fresh).toBe(1);
  });

  it('keeps TDZ checks through the backend', () => {
    const program = compileModule(
      makeModule([], [
        makeFunction({
          id: 0,
          blocks: [
            {
              id: 0,
              loopDepth: 0,
              isHotLoop: false,
              ops: [
                { op: 'LOAD_UNINIT', dst: 0 },
                { op: 'CHECK_TDZ', src: 0 },
              ],
              terminator: ret(0),
            },
          ],
        }),
      ]),
    );
    expect(() => runtime.runVm(program, 0)).toThrow(ReferenceError);
  });

  it('calls a statically known function with a contiguous argument window', () => {
    const program = compileModule(
      makeModule([{ kind: 'number', value: 41 }, { kind: 'number', value: 1 }], [
        makeFunction({
          id: 0,
          localCount: 4,
          blocks: [
            {
              id: 0,
              loopDepth: 0,
              isHotLoop: false,
              ops: [
                { op: 'CONST', dst: 0, constIdx: 0 },
                {
                  op: 'CALL_DIRECT',
                  dst: 1,
                  fnId: 1,
                  argCount: 1,
                  argStartSlot: 0,
                },
              ],
              terminator: ret(1),
            },
          ],
        }),
        makeFunction({
          id: 1,
          totalParams: 1,
          localCount: 3,
          blocks: [
            {
              id: 0,
              loopDepth: 0,
              isHotLoop: false,
              ops: [
                { op: 'CONST', dst: 1, constIdx: 1 },
                { op: 'ADD_ANY', dst: 2, a: 0, b: 1 },
              ],
              terminator: ret(2),
            },
          ],
        }),
      ]),
    );
    expect(runtime.runVm(program, 0)).toBe(42);
  });

  it('rejects IR nodes the v0 backend cannot express', () => {
    const program = makeModule([], [
      makeFunction({
        id: 0,
        blocks: [
          {
            id: 0,
            loopDepth: 0,
            isHotLoop: false,
            ops: [{ op: 'MAKE_CLOSURE', dst: 0, fnId: 0, cellCount: 0, cellStartSlot: 0 }],
            terminator: ret(0),
          },
        ],
      }),
    ]);
    expect(() => compileModule(program)).toThrow(UnsupportedIrError);
  });

  it('rejects frames whose locals do not cover the parameters', () => {
    const program = makeModule([], [
      makeFunction({
        id: 0,
        totalParams: 3,
        localCount: 2,
        blocks: [
          {
            id: 0,
            loopDepth: 0,
            isHotLoop: false,
            ops: [],
            terminator: ret(0),
          },
        ],
      }),
    ]);
    expect(() => compileModule(program)).toThrow(/localCount/);
  });
});
