import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { collectUsedOpcodes, compileModule } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { OPS, Op, type Opcode } from '../src/isa/spec.js';
import { packProgram } from '../src/pack/index.js';
import { buildChaosPlans } from '../src/runtime/chaos/plans.js';
import { synthesizeChaosHop } from '../src/runtime/chaos/index.js';
import { Assembler, type BinaryOp, type UnaryOp } from '../src/runtime/encode.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';
import type { ChaosEngineId, VmNodeCode, VmProgram } from '../src/runtime/types.js';
import { runVm } from '../src/runtime/vm.js';

/**
 * Parity harness: every opcode must behave the same in the in-process VM
 * (`runVm`) and in the emitted standalone runtime (`emitStandaloneRuntime`).
 *
 * The two runtimes are independent implementations of the same ISA, so this
 * test is the regression net for the emitter. It also asserts a *lower bound*
 * on coverage: every opcode in `OPS` must be exercised by a fixture below,
 * except the documented spike-only opcodes that no lowering path emits.
 */

const RUNTIME_NAME = '__parity_run';

/** `LEN`/`LOAD_IDX` read the benchmark-only `objects` side table, which the
 * standalone runtime has no way to receive. No lowering path emits them. */
const EMITTER_EXEMPT: readonly Opcode[] = [OPS.LEN.id, OPS.LOAD_IDX.id];

type EmittedRunner = (
  id: number,
  args: unknown[],
  thisValue: unknown,
  env?: unknown,
) => unknown;

function emittedRunner(
  program: VmProgram,
  packed = false,
  chaosPlans?: ReadonlyMap<number, unknown>,
): EmittedRunner {
  const code = emitStandaloneRuntime(program, {
    runtimeFnName: RUNTIME_NAME,
    ...(packed ? { packed: packProgram(program, { seed: 0x5eed }) } : {}),
    ...(chaosPlans === undefined ? {} : { chaosPlans }),
  });
  const factory = new Function(`${code}\nreturn ${RUNTIME_NAME};`) as () => EmittedRunner;
  return factory();
}

function isPromise(value: unknown): value is Promise<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

interface Outcome {
  value: unknown;
  threw: string | null;
}

/** Error identity without messages: the two runtimes phrase them differently. */
function describeThrown(error: unknown): string {
  return error instanceof Error
    ? error.constructor.name
    : `throw:${typeof error}:${String(error)}`;
}

async function settle(run: () => unknown): Promise<Outcome> {
  try {
    let value = run();
    if (isPromise(value)) value = await value;
    return { value, threw: null };
  } catch (error) {
    return { value: undefined, threw: describeThrown(error) };
  }
}

function makeSandbox(): Record<string, unknown> {
  const sandbox = Object.create(globalThis) as Record<string, unknown>;
  sandbox.out = undefined;
  return sandbox;
}

const covered = new Set<number>();

function markCovered(program: VmProgram): void {
  for (const opcode of collectUsedOpcodes(program)) covered.add(opcode);
}

function programOf(slotCount: number, paramCount: number, build: (a: Assembler) => void): VmProgram {
  return {
    functions: [assemble(slotCount, paramCount, build)],
  };
}

function assemble(
  slotCount: number,
  paramCount: number,
  build: (a: Assembler) => void,
): ReturnType<Assembler['finish']> {
  const assembler = new Assembler(slotCount, paramCount);
  build(assembler);
  return assembler.finish();
}

interface Fixture {
  readonly name: string;
  readonly program: VmProgram;
  readonly args?: readonly unknown[];
  /** Per-engine chaos plans for programs that use engine 4. */
  readonly chaosPlans?: ReadonlyMap<number, unknown>;
  readonly expected: { value: unknown } | { threw: string };
}

async function runFixture(fixture: Fixture): Promise<void> {
  markCovered(fixture.program);
  const args = fixture.args ?? [];
  const sandbox = makeSandbox();
  const vm = await settle(() =>
    runVm(fixture.program, 0, args, {
      globals: sandbox,
      ...(fixture.chaosPlans === undefined ? {} : { chaosPlans: fixture.chaosPlans }),
    }),
  );
  const runner = emittedRunner(fixture.program, false, fixture.chaosPlans);
  const emitted = await settle(() => runner(0, [...args], undefined, sandbox));
  const packedRunner = emittedRunner(fixture.program, true, fixture.chaosPlans);
  const packed = await settle(() => packedRunner(0, [...args], undefined, makeSandbox()));

  expect(emitted, `${fixture.name}: emitted runtime diverged from runVm`).toEqual(vm);
  expect(packed, `${fixture.name}: packed runtime diverged from runVm`).toEqual(vm);
  if ('threw' in fixture.expected) {
    expect(vm.threw, fixture.name).toBe(fixture.expected.threw);
  } else {
    expect(vm, fixture.name).toEqual({ value: fixture.expected.value, threw: null });
  }
}

// --- opcode fixtures -------------------------------------------------------

const BINARY_CASES: readonly [string, BinaryOp, unknown, unknown, unknown][] = [
  ['ADD_I32', 'ADD_I32', 7, 3, 10],
  ['SUB_I32', 'SUB_I32', 7, 3, 4],
  ['MUL_I32', 'MUL_I32', 7, 3, 21],
  ['IMUL32', 'IMUL32', 0x7fffffff, 2, -2],
  ['BIT_AND', 'BIT_AND', 0b1100, 0b1010, 0b1000],
  ['BIT_OR', 'BIT_OR', 0b1100, 0b1010, 0b1110],
  ['BIT_XOR', 'BIT_XOR', 0b1100, 0b1010, 0b0110],
  ['SHL', 'SHL', 7, 3, 56],
  ['SHR', 'SHR', -16, 2, -4],
  ['USHR', 'USHR', 10, 1, 5],
  ['LT', 'LT', 3, 7, true],
  ['LTE', 'LTE', 7, 7, true],
  ['GT', 'GT', 7, 3, true],
  ['GTE', 'GTE', 7, 7, true],
  ['SEQ', 'SEQ', 7, 7, true],
  ['ADD_ANY', 'ADD_ANY', 'a', 1, 'a1'],
  ['SUB_ANY', 'SUB_ANY', '7', 2, 5],
  ['MUL_ANY', 'MUL_ANY', '7', 2, 14],
  ['DIV_ANY', 'DIV_ANY', 7, 2, 3.5],
  ['MOD_ANY', 'MOD_ANY', 7, 2, 1],
  ['POW_ANY', 'POW_ANY', 2, 10, 1024],
  ['EQ', 'EQ', '7', 7, true],
  ['NEQ', 'NEQ', '7', 8, true],
  ['SNEQ', 'SNEQ', '7', 7, true],
];

const UNARY_CASES: readonly [string, UnaryOp, unknown, unknown][] = [
  ['NEG', 'NEG', 5, -5],
  ['POS', 'POS', '5', 5],
  ['NOT', 'NOT', 0, true],
  ['BIT_NOT', 'BIT_NOT', 5, -6],
  ['TYPEOF', 'TYPEOF', 'x', 'string'],
];

function binaryFixture(
  name: string,
  op: BinaryOp,
  left: unknown,
  right: unknown,
  expected: unknown,
): Fixture {
  return {
    name,
    program: programOf(8, 0, (a) => {
      a.loadConst(0, left);
      a.loadConst(1, right);
      a.bin(op, 2, 0, 1);
      a.ret(2);
    }),
    expected: { value: expected },
  };
}

function unaryFixture(name: string, op: UnaryOp, operand: unknown, expected: unknown): Fixture {
  return {
    name,
    program: programOf(8, 0, (a) => {
      a.loadConst(0, operand);
      a.unary(op, 1, 0);
      a.ret(1);
    }),
    expected: { value: expected },
  };
}

const FIXTURES: readonly Fixture[] = [
  ...BINARY_CASES.map(([name, op, left, right, expected]) =>
    binaryFixture(name, op, left, right, expected),
  ),
  ...UNARY_CASES.map(([name, op, operand, expected]) =>
    unaryFixture(name, op, operand, expected),
  ),
  {
    name: 'MOV',
    program: programOf(8, 0, (a) => {
      a.loadConst(0, 11);
      a.move(1, 0);
      a.ret(1);
    }),
    expected: { value: 11 },
  },
  {
    name: 'INC/DEC',
    program: programOf(8, 0, (a) => {
      a.loadConst(0, 41);
      a.inc(0);
      a.dec(0);
      a.ret(0);
    }),
    expected: { value: 41 },
  },
  {
    name: 'POST_INC',
    program: programOf(8, 0, (a) => {
      a.loadConst(0, 41);
      a.postInc(1, 0);
      a.ret(1);
    }),
    expected: { value: 41 },
  },
  {
    name: 'POST_INC updates the source slot',
    program: programOf(8, 0, (a) => {
      a.loadConst(0, 41);
      a.postInc(1, 0);
      a.ret(0);
    }),
    expected: { value: 42 },
  },
  {
    name: 'POST_DEC',
    program: programOf(8, 0, (a) => {
      a.loadConst(0, 41);
      a.postDec(1, 0);
      a.ret(0);
    }),
    expected: { value: 40 },
  },
  {
    name: 'counted loop with JLT and ADD_JMP',
    program: programOf(8, 0, (a) => {
      const body = a.label();
      const exit = a.label();
      a.loadConst(0, 0);
      a.loadConst(1, 0);
      a.loadConst(2, 1);
      a.loadConst(3, 5);
      a.place(body);
      a.jlt(0, 3, exit);
      a.bin('ADD_I32', 1, 1, 0);
      a.addJmp(0, 2, body);
      a.place(exit);
      a.ret(1);
    }),
    expected: { value: 10 },
  },
  {
    name: 'JMP_IF_FALSE takes the false edge',
    program: programOf(8, 0, (a) => {
      const alternate = a.label();
      a.loadConst(0, 0);
      a.loadConst(1, 'false-edge');
      a.loadConst(2, 'then-edge');
      a.jumpIfFalse(0, alternate);
      a.ret(2);
      a.place(alternate);
      a.ret(1);
    }),
    expected: { value: 'false-edge' },
  },
  {
    name: 'JMP skips the taken branch',
    program: programOf(8, 0, (a) => {
      const target = a.label();
      a.loadConst(0, 'skipped');
      a.loadConst(1, 'landed');
      a.jump(target);
      a.ret(0);
      a.place(target);
      a.ret(1);
    }),
    expected: { value: 'landed' },
  },
  {
    name: 'JGT falls through when the comparison holds',
    program: programOf(8, 0, (a) => {
      const falseEdge = a.label();
      a.loadConst(0, 5);
      a.loadConst(1, 3);
      a.loadConst(2, 'hit');
      a.loadConst(3, 'miss');
      a.jgt(0, 1, falseEdge);
      a.ret(2);
      a.place(falseEdge);
      a.ret(3);
    }),
    expected: { value: 'hit' },
  },
  {
    name: 'JGT branches on the false edge',
    program: programOf(8, 0, (a) => {
      const falseEdge = a.label();
      a.loadConst(0, 3);
      a.loadConst(1, 5);
      a.loadConst(2, 'hit');
      a.loadConst(3, 'miss');
      a.jgt(0, 1, falseEdge);
      a.ret(2);
      a.place(falseEdge);
      a.ret(3);
    }),
    expected: { value: 'miss' },
  },
  {
    name: 'JSEQ falls through when equal',
    program: programOf(8, 0, (a) => {
      const falseEdge = a.label();
      a.loadConst(0, 5);
      a.loadConst(1, 5);
      a.loadConst(2, 'hit');
      a.loadConst(3, 'miss');
      a.jseq(0, 1, falseEdge);
      a.ret(2);
      a.place(falseEdge);
      a.ret(3);
    }),
    expected: { value: 'hit' },
  },
  {
    name: 'JBITNZ',
    program: programOf(8, 0, (a) => {
      const hit = a.label();
      a.loadConst(0, 0b100);
      a.loadConst(1, 0b110);
      a.loadConst(2, 'hit');
      a.loadConst(3, 'miss');
      a.jbitnz(0, 1, hit);
      a.ret(3);
      a.place(hit);
      a.ret(2);
    }),
    expected: { value: 'hit' },
  },
  {
    name: 'XOR_USHR',
    program: programOf(8, 0, (a) => {
      a.loadConst(0, 0x1234_5678);
      a.loadConst(1, 13);
      a.xorUshr(0, 1);
      a.ret(0);
    }),
    expected: { value: (0x1234_5678 ^ (0x1234_5678 >>> 13)) | 0 },
  },
  {
    name: 'ROTL',
    program: programOf(8, 0, (a) => {
      a.loadConst(0, 0x8000_0001 | 0);
      a.loadConst(1, 1);
      a.rotl(0, 1);
      a.ret(0);
    }),
    expected: { value: 3 },
  },
  {
    name: 'THROW of a primitive',
    program: programOf(8, 0, (a) => {
      a.loadConst(0, 'boom');
      a.throwValue(0);
    }),
    expected: { threw: 'throw:string:boom' },
  },
  {
    name: 'exception handler catches and stores the catch slot',
    program: (() => {
      const a = new Assembler(8, 0);
      a.loadConst(0, 42);
      a.loadConst(1, 'unused');
      a.throwValue(0);
      const catchLabel = a.label();
      a.place(catchLabel);
      const catchOffset = a.offsetOf(catchLabel)!;
      a.ret(2);
      const fn = a.finish();
      return {
        functions: [
          {
            ...fn,
            blocks: [
              { id: 0, offset: 0 },
              { id: 1, offset: catchOffset },
            ],
            handlers: [{ tryStart: 0, tryEnd: 0, catchOffset, catchSlot: 2 }],
          },
        ],
      };
    })(),
    expected: { value: 42 },
  },
  {
    name: 'CALL_DIRECT',
    program: (() => {
      const caller = new Assembler(8, 0);
      caller.loadConst(1, 20);
      caller.loadConst(2, 22);
      caller.callDirect(0, 1, 2, 1);
      caller.ret(0);
      const callee = new Assembler(4, 2);
      callee.ret(0);
      return { functions: [caller.finish(), callee.finish()] };
    })(),
    expected: { value: 20 },
  },
  {
    name: 'MAKE_FUNCTION and CALL',
    program: (() => {
      const caller = new Assembler(8, 0);
      caller.makeFunction(0, 1);
      caller.call(1, 0, 0, 0);
      caller.ret(1);
      const callee = new Assembler(4, 0);
      callee.loadConst(0, 7);
      callee.ret(0);
      return { functions: [caller.finish(), callee.finish()] };
    })(),
    expected: { value: 7 },
  },
  {
    name: 'CALL_ARGS',
    program: (() => {
      const caller = new Assembler(8, 0);
      caller.makeFunction(0, 1);
      caller.loadConst(2, 1);
      caller.loadConst(3, 2);
      caller.arrNew(1, 2, 2);
      caller.callArgs(4, 0, 5, 1);
      caller.ret(4);
      const callee = new Assembler(4, 2);
      callee.bin('ADD_I32', 2, 0, 1);
      callee.ret(2);
      return { functions: [caller.finish(), callee.finish()] };
    })(),
    expected: { value: 3 },
  },
  {
    name: 'CALL_METHOD binds the receiver',
    program: (() => {
      const caller = new Assembler(8, 0);
      caller.objNew(0);
      caller.makeFunction(1, 1);
      caller.loadConst(2, 'x');
      caller.loadConst(3, 5);
      caller.setProp(0, 2, 3, false);
      caller.loadConst(4, 'm');
      caller.setProp(0, 4, 1, false);
      caller.callMethod(5, 0, 4, 0, 0);
      caller.ret(5);
      const callee = new Assembler(4, 0);
      callee.getThis(0);
      callee.loadConst(1, 'x');
      callee.getProp(2, 0, 1);
      callee.ret(2);
      return { functions: [caller.finish(), callee.finish()] };
    })(),
    expected: { value: 5 },
  },
  {
    name: 'CELL_GET installs a captured cell',
    program: (() => {
      const caller = new Assembler(8, 0);
      caller.loadConst(0, 5);
      caller.cellNew(1, 0);
      caller.makeClosure(2, 1, 1, 1);
      caller.call(3, 2, 0, 0);
      caller.ret(3);
      const callee = new Assembler(4, 0, [0]);
      callee.cellGet(1, 0);
      callee.ret(1);
      return { functions: [caller.finish(), callee.finish()] };
    })(),
    expected: { value: 5 },
  },
  {
    name: 'CELL_SET writes through the cell',
    program: (() => {
      const caller = new Assembler(8, 0);
      caller.loadConst(0, 1);
      caller.cellNew(1, 0);
      caller.makeClosure(2, 1, 1, 1);
      caller.call(3, 2, 0, 0);
      caller.ret(3);
      const callee = new Assembler(4, 0, [0]);
      callee.loadConst(1, 9);
      callee.cellSet(0, 1);
      callee.cellGet(2, 0);
      callee.ret(2);
      return { functions: [caller.finish(), callee.finish()] };
    })(),
    expected: { value: 9 },
  },
  {
    name: 'NEW on a native constructor',
    program: programOf(8, 0, (a) => {
      a.loadGlobal(0, 'Array');
      a.loadConst(2, 1);
      a.loadConst(3, 2);
      a.construct(1, 0, 2, 2);
      a.ret(1);
    }),
    expected: { value: [1, 2] },
  },
  {
    name: 'NEW_ARGS',
    program: programOf(8, 0, (a) => {
      a.loadGlobal(0, 'Array');
      a.loadConst(2, 3);
      a.loadConst(3, 4);
      a.arrNew(1, 2, 2);
      a.newArgs(4, 0, 1);
      a.ret(4);
    }),
    expected: { value: [3, 4] },
  },
  {
    name: 'GET_ARGS exposes strict arguments',
    program: programOf(8, 1, (a) => {
      a.getArgs(1);
      a.loadConst(2, 'length');
      a.getProp(3, 1, 2);
      a.ret(3);
    }),
    args: [1, 2, 3],
    expected: { value: 3 },
  },
  {
    name: 'REST_ARGS',
    program: programOf(8, 2, (a) => {
      a.restArgs(2, 1);
      a.ret(2);
    }),
    args: [1, 2, 3],
    expected: { value: [2, 3] },
  },
  {
    name: 'ARRAY_REST',
    program: programOf(8, 0, (a) => {
      a.loadConst(0, 1);
      a.loadConst(1, 2);
      a.loadConst(2, 3);
      a.arrNew(3, 3, 0);
      a.arrayRest(4, 3, 1);
      a.ret(4);
    }),
    expected: { value: [2, 3] },
  },
  {
    name: 'OBJECT_REST',
    program: programOf(8, 0, (a) => {
      a.objNew(0);
      a.loadConst(1, 'a');
      a.loadConst(2, 1);
      a.setProp(0, 1, 2, false);
      a.loadConst(3, 'b');
      a.loadConst(4, 2);
      a.setProp(0, 3, 4, false);
      a.loadConst(5, 'a');
      a.arrNew(6, 1, 5);
      a.objectRest(7, 0, 6);
      a.ret(7);
    }),
    expected: { value: { b: 2 } },
  },
  {
    name: 'OBJ_SPREAD copies own enumerable keys',
    program: programOf(8, 0, (a) => {
      a.objNew(0);
      a.loadConst(1, 'x');
      a.loadConst(2, 1);
      a.setProp(0, 1, 2, false);
      a.objNew(3);
      a.objSpread(3, 0);
      a.ret(3);
    }),
    expected: { value: { x: 1 } },
  },
  {
    name: 'ARR_PUSH',
    program: programOf(8, 0, (a) => {
      a.arrNew(0, 0, 0);
      a.loadConst(1, 1);
      a.arrPush(0, 1);
      a.loadConst(2, 2);
      a.arrPush(0, 2);
      a.ret(0);
    }),
    expected: { value: [1, 2] },
  },
  {
    name: 'GET_PROP/SET_PROP/DEL_PROP/IN',
    program: programOf(8, 0, (a) => {
      a.objNew(0);
      a.loadConst(1, 'keep');
      a.loadConst(2, 7);
      a.setProp(0, 1, 2, false);
      a.loadConst(3, 'drop');
      a.setProp(0, 3, 2, false);
      a.delProp(4, 0, 3, false);
      a.hasProp(5, 3, 0);
      a.getProp(6, 0, 1);
      a.ret(6);
    }),
    expected: { value: 7 },
  },
  {
    name: 'TDZ: LOAD_UNINIT then CHECK_TDZ throws',
    program: programOf(8, 0, (a) => {
      a.loadUninit(0);
      a.checkTdz(0);
      a.ret(0);
    }),
    expected: { threw: 'ReferenceError' },
  },
  {
    name: 'NEW_REGEXP',
    program: programOf(8, 0, (a) => {
      a.newRegExp(0, 'a+', 'g');
      a.loadConst(1, 'source');
      a.getProp(2, 0, 1);
      a.ret(2);
    }),
    expected: { value: 'a+' },
  },
  {
    name: 'REQUIRE_OBJECT',
    program: programOf(8, 0, (a) => {
      a.loadConst(0, 1);
      a.requireObject(0);
      a.ret(0);
    }),
    expected: { threw: 'TypeError' },
  },
  {
    name: 'MESH_JUMP transfers to another node',
    program: (() => {
      const node0 = new Assembler(8, 0);
      const node1 = new Assembler(8, 0);
      const entryLabel = node1.label();
      node0.loadConst(5, 41);
      node0.meshJump(1, entryLabel);
      node0.ret(5);
      node1.place(entryLabel);
      node1.inc(5);
      node1.ret(5);
      const resolved = [node0, node1];
      node0.resolveMeshTargets((node, label) => resolved[node]?.offsetOf(label));
      const a0 = node0.finish();
      const a1 = node1.finish();
      return {
        functions: [
          {
            ...a0,
            nodes: [
              { nodeId: 0, code: a0.code, consts: a0.consts, blocks: [], handlers: [] },
              { nodeId: 1, code: a1.code, consts: a1.consts, blocks: [], handlers: [] },
            ],
          },
        ],
      };
    })(),
    expected: { value: 42 },
  },
  ...([[0], [1], [2], [3], [4], [0, 2], [0, 1, 2], [0, 3], [3, 2, 0], [0, 4], [4, 2, 3]] as const).map((chain) => ({
    name: `CHAOS_JUMP chain [${chain.join(',')}]`,
    program: chaosProgram(chain),
    ...(chain.includes(4) ? { chaosPlans: buildChaosPlans(0x51ed) } : {}),
    expected: { value: 910 },
  })),
];

/**
 * Multi-slot chaos fixture: node 0 writes six distinct constants into physical
 * layout `from` (with 2 scratch slots), jumps through `chain` (1..3 hops,
 * exercising σ_g/σ_g⁻¹, MapQueue live requeue, and GenPingPong cross-slot swaps),
 * and node 1 folds physical layout `to` with position-dependent weights
 * (`1*10+2*20+...+6*60 = 910`).
 */
function chaosProgram(chain: readonly ChaosEngineId[]): VmProgram {
  const slotCount = 8;
  const salt16 = 0x1234;
  const from = [2, 5, 0, 4, 1, 3, 6, 7];
  const midA = [5, 0, 3, 2, 4, 1, 7, 6];
  const midB = [1, 4, 2, 5, 0, 3, 6, 7];
  const to = [4, 1, 3, 0, 5, 2, 7, 6];
  const intermediates = [midA, midB];
  const dagPlan = buildChaosPlans(0x51ed).get(4);

  const hops = [];
  let salt = salt16 >>> 0;
  let currentFrom: readonly number[] = from;
  for (let i = 0; i < chain.length; i++) {
    const last = i === chain.length - 1;
    const engine = chain[i]!;
    const currentTo = last ? to : intermediates[i % intermediates.length]!;
    const targetOut32 = last ? ((1 << 16) | 0) >>> 0 : (0x9e370001 + i * 0x1111) >>> 0;
    const hop = synthesizeChaosHop(
      engine,
      slotCount,
      currentFrom,
      currentTo,
      targetOut32,
      salt,
      0x51ed + i * 17,
      engine === 4 ? dagPlan : undefined,
    );
    hops.push({ engine, ticket: hop.ticket, prog: hop.prog });
    salt = targetOut32;
    currentFrom = currentTo;
  }

  const entryCode: number[] = [];
  for (let logical = 0; logical < 6; logical++) {
    entryCode.push(Op.CONST, from[logical]!, logical);
  }
  entryCode.push(Op.CHAOS_JUMP, 0, salt16, Op.RET, from[0]!);
  const entry: VmNodeCode = {
    nodeId: 0,
    code: new Uint16Array(entryCode),
    consts: [10, 20, 30, 40, 50, 60],
    blocks: [],
    handlers: [],
    permutation: from,
  };

  // Scratch slots: acc = to[6], tmp = to[7]. Consts: [0, 1, 2, 3, 4, 5, 6].
  const acc = to[6]!;
  const tmp = to[7]!;
  const targetCode: number[] = [Op.CONST, acc, 0];
  for (let logical = 0; logical < 6; logical++) {
    targetCode.push(Op.CONST, tmp, logical + 1);
    targetCode.push(Op.MUL_I32, tmp, to[logical]!, tmp);
    targetCode.push(Op.ADD_I32, acc, acc, tmp);
  }
  targetCode.push(Op.RET, acc);
  const target: VmNodeCode = {
    nodeId: 1,
    code: new Uint16Array(targetCode),
    consts: [0, 1, 2, 3, 4, 5, 6],
    blocks: [],
    handlers: [],
  };

  return {
    functions: [
      {
        code: entry.code,
        consts: entry.consts,
        slotCount,
        paramCount: 0,
        capturedSlots: [],
        blocks: [],
        handlers: [],
        nodes: [entry, target],
        chaos: [{ hops }],
      },
    ],
  };
}

describe('emitter parity: assembled opcode fixtures', () => {
  for (const fixture of FIXTURES) {
    it(fixture.name, async () => {
      await runFixture(fixture);
    });
  }
});

// --- source-driven fixtures ------------------------------------------------

function compileSource(code: string): VmProgram {
  const parsed = parseSync('parity.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error('parity fixture does not parse');
  const { module } = lowerProgram(parsed.program, { sourceType: 'module' });
  return compileModule(module);
}

async function runSource(code: string): Promise<void> {
  const program = compileSource(code);
  markCovered(program);

  const vmSandbox = makeSandbox();
  const vm = await settle(() => runVm(program, 0, [], { globals: vmSandbox }));
  const vmOut = await settle(() => vmSandbox.out);

  // The emitted runtime resolves and writes globals through the `env` argument,
  // mirroring the in-process VM's `globals` option.
  const emittedSandbox = makeSandbox();
  const runner = emittedRunner(program);
  const emitted = await settle(() => runner(0, [], undefined, emittedSandbox));
  const emittedOut = await settle(() => emittedSandbox.out);

  const packedSandbox = makeSandbox();
  const packedRunner = emittedRunner(program, true);
  const packed = await settle(() => packedRunner(0, [], undefined, packedSandbox));
  const packedOut = await settle(() => packedSandbox.out);

  expect(vm, 'runVm failed').toEqual({ value: undefined, threw: null });
  expect(emitted, 'emitted runtime failed').toEqual({ value: undefined, threw: null });
  expect(packed, 'packed runtime failed').toEqual({ value: undefined, threw: null });
  expect(emittedOut.value).toEqual(vmOut.value);
  expect(packedOut.value).toEqual(vmOut.value);
}

describe('emitter parity: source fixtures', () => {
  const CASES: readonly [string, string][] = [
    [
      'classes, super and constructors',
      `class A { m() { return 4; } }
       class B extends A { m() { return super.m() + 1; } }
       class C extends A { constructor() { super(); this.x = 2; } }
       class D extends A { constructor(...args) { super(...args); } }
       out = new B().m() + new C().x + (new D().m ? 1 : 0);`,
    ],
    [
      'super property read',
      `class A { m() { return 4; } }
       class E extends A { read() { return super.m === A.prototype.m; } }
       out = new E().read();`,
    ],
    [
      'typeof on an undeclared name',
      `out = typeof notDefinedAnywhere;`,
    ],
    [
      'rest, object rest and spread',
      `const [first, ...rest] = [1, 2, 3];
       const { x, ...others } = { x: 1, y: 2, z: 3 };
       out = first + rest.length + x + Object.keys(others).length;`,
    ],
    [
      'array literal push and spread',
      `const base = [1, 2];
       const merged = [...base, 3];
       out = merged.length;`,
    ],
    [
      'delete and in',
      `const o = { keep: 1, drop: 2 };
       delete o.drop;
       out = ("drop" in o ? 1 : 0) + ("keep" in o ? 10 : 0);`,
    ],
    [
      'regexp literal',
      `out = /b+/.test("abbc");`,
    ],
    [
      'for-of iteration',
      `let sum = 0;
       for (const v of [1, 2, 3]) sum += v;
       out = sum;`,
    ],
    [
      'arguments object',
      `function f() { return arguments.length + arguments[0]; }
       out = f(4, 5);`,
    ],
    [
      'rest parameters',
      `function f(head, ...tail) { return head + tail.length; }
       out = f(1, 2, 3);`,
    ],
    [
      'closure over a mutable cell',
      `function counter() { let n = 0; return () => ++n; }
       const next = counter();
       next(); next();
       out = next();`,
    ],
    [
      'try/catch/finally',
      `let log = "";
       try { throw new Error("x"); } catch (e) { log += e.message; } finally { log += "!"; }
       out = log;`,
    ],
    [
      'async await',
      `async function f() { return (await Promise.resolve(7)) + 1; }
       out = f();`,
    ],
  ];

  for (const [name, code] of CASES) {
    it(name, async () => {
      await runSource(code);
    });
  }
});

// --- coverage gate ---------------------------------------------------------

describe('emitter parity: coverage', () => {
  it('exercises every opcode the emitter must implement', () => {
    const expected = Object.values(OPS)
      .map((definition) => definition.id)
      .filter((id) => !EMITTER_EXEMPT.includes(id));
    const nameOf = new Map<number, string>(
      Object.entries(OPS).map(([name, definition]) => [definition.id, name]),
    );
    const missing = expected.filter((id) => !covered.has(id)).map((id) => nameOf.get(id));
    expect(missing, `covered ${String(covered.size)} opcodes`).toEqual([]);
  });

  it('keeps the spike-only exemptions at exactly LEN and LOAD_IDX', () => {
    expect(EMITTER_EXEMPT).toEqual([OPS.LEN.id, OPS.LOAD_IDX.id]);
  });
});


