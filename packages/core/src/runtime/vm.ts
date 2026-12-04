import { DEFAULT_MAX_CALL_DEPTH } from '../options.js';
import {
  dynamicSuperopSpec,
  type DynamicSuperopArg,
  type DynamicSuperopSpec,
} from '../isa/dynamic-superops.js';
import {
  addAny,
  divideAny,
  looseEquals,
  moduloAny,
  multiplyAny,
  powerAny,
  stepNumeric,
  strictNotEquals,
  subtractAny,
  toNumeric,
} from './coerce.js';
import { assertNever, blockIdAt, handlerAt, totalInstructions } from './handlers.js';
import { createFiberState, isFiberSafePoint, runFiberSlice } from './fiber.js';
import { runChaosHop } from './chaos/index.js';
import { verifyProgramIntegrity } from './integrity.js';
import { NodePool, programHasSealedNodes, releaseExecution } from './pool.js';
import {
  beginPerCallFrame,
  createEpochState,
  dropPerCallLut,
  readPerCallConstant,
  releaseFramePerCall,
} from './percall.js';
import { Op, type Opcode } from './isa.js';
import { remapSlots } from './slots.js';
import {
  TDZ,
  type AsyncCapability,
  type AsyncHopPolicy,
  type AwaitSuspendRecord,
  type Cell,
  type Execution,
  type ExecutionOutcome,
  type FiberPolicy,
  type FiberSliceInfo,
  type Frame,
  type PerCallPolicy,
  type PerCallStats,
  type GlobalCell,
  type RuntimeContext,
  type SlotFile,
  type SlotKind,
  type SuspendRecord,
  type TamperPolicy,
  type VmBlockStart,
  type VmClassInstance,
  type VmClosure,
  type VmClosureMeta,
  type VmFunction,
  type VmHandler,
  type VmNodeCode,
  type VmProgram,
  type VmRunOptions,
} from './types.js';
import {
  VmClass,
  collectObjectRest,
  copyDataProperties,
  createArgumentsObject,
  isVmClass,
  loadGlobalValue,
  makeMixedSlotFile,
  sliceArrayRest,
  storeGlobalValue,
  superBaseOf,
  typeofGlobalValue,
} from './values.js';

export {
  VmClass,
  totalInstructions,
  type AsyncHopPolicy,
  type Cell,
  type FiberPolicy,
  type FiberSliceInfo,
  type GlobalCell,
  type PerCallPolicy,
  type PerCallStats,
  type SlotFile,
  type SlotKind,
  type TamperPolicy,
  type VmBlockStart,
  type VmClosure,
  type VmClosureMeta,
  type VmFunction,
  type VmHandler,
  type VmNodeCode,
  type VmProgram,
  type VmRunOptions,
};

const CLOSURE_META = new WeakMap<Function, VmClosureMeta>();

function closureMetaOf(value: unknown): VmClosureMeta | undefined {
  return typeof value === 'function' ? CLOSURE_META.get(value) : undefined;
}

function classCtorMetaOf(ctor: VmClosure): VmClosureMeta {
  const meta = closureMetaOf(ctor);
  if (meta === undefined) {
    throw new TypeError('class constructor is not a virtualized function');
  }
  return meta;
}

/**
 * Builds a callable VM function. Host code (array callbacks, promise
 * reactions, timers) can call it directly; the body runs a nested synchronous
 * execution, or returns the async call's promise.
 */
function createClosure(
  context: RuntimeContext,
  fnId: number,
  cells: readonly Cell[] = [],
  thisVal: unknown = undefined,
  home: unknown = undefined,
): VmClosure {
  const meta: VmClosureMeta = { fnId, cells, thisVal, home, context };
  const closure = Object.assign(function (this: unknown, ...args: unknown[]): unknown {
    if (new.target !== undefined) {
      throw new TypeError('constructing virtualized functions is not supported yet');
    }
    return invokeClosure(meta, args, this);
  });
  CLOSURE_META.set(closure, meta);
  return closure;
}

function invokeClosure(
  meta: VmClosureMeta,
  args: readonly unknown[],
  thisArg: unknown,
): unknown {
  const context = meta.context;
  verifyProgramIntegrity(context.program, context.tamper);
  const fn = context.program.functions[meta.fnId];
  if (fn === undefined) {
    throw new RangeError(`Unknown function id ${String(meta.fnId)}`);
  }
  const callThis = fn.isArrow === true ? meta.thisVal : thisArg;
  if (fn.isAsync === true) {
    return startAsync(context, meta.fnId, args, meta.cells, callThis, meta.home);
  }
  const frames = [makeFrame(context, meta.fnId, args, -1, callThis, meta.cells, undefined, meta.home)];
  try {
    const outcome = drive(context, { frames, capability: null });
    if (outcome.kind === 'return') return outcome.value;
  } catch (error) {
    releaseExecution(context.pool, frames);
    throw error;
  }
  releaseExecution(context.pool, frames);
  throw new TypeError('a virtualized function suspended unexpectedly');
}

function programUsesChaosEngine(program: VmProgram, engine: number): boolean {
  for (const fn of program.functions) {
    for (const edge of fn.chaos ?? []) {
      for (const hop of edge.hops) {
        if (hop.engine === engine) return true;
      }
    }
  }
  return false;
}

/**
 * Runs `entryFnId` to completion on a heap-allocated frame stack.
 */
export function runVm(
  program: VmProgram,
  entryFnId: number,
  args: readonly unknown[] = [],
  options: VmRunOptions = {},
): unknown {
  if (
    options.engineMaps === undefined &&
    program.functions.some((fn) => fn.physical === true)
  ) {
    throw new RangeError('runVm requires engineMaps for a program with physical opcodes');
  }
  if (
    options.chaosPlans?.get(4) === undefined &&
    programUsesChaosEngine(program, 4)
  ) {
    throw new RangeError('runVm requires chaosPlans for chaos engine 4');
  }
  verifyProgramIntegrity(program, options.tamper);
  const pool =
    options.pool ??
    (programHasSealedNodes(program) ? new NodePool(program) : undefined);
  const context: RuntimeContext = {
    program,
    maxCallDepth: options.maxCallDepth ?? DEFAULT_MAX_CALL_DEPTH,
    counters: options.counters,
    objects: options.objects ?? [],
    globals: options.globals ?? (globalThis as unknown as Record<string, unknown>),
    globalLexical: options.globalLexical ?? new Map<string, GlobalCell>(),
    slotKind: options.slotKind ?? 'general',
    ...(pool === undefined ? {} : { pool }),
    ...(options.engineMaps === undefined ? {} : { engineMaps: options.engineMaps }),
    ...(options.chaosPlans === undefined ? {} : { chaosPlans: options.chaosPlans }),
    ...(options.superops === undefined ? {} : { superops: options.superops }),
    ...(options.asyncHops === undefined ? {} : { asyncHops: options.asyncHops }),
    ...(options.onAsyncHop === undefined ? {} : { onAsyncHop: options.onAsyncHop }),
    ...(options.fiber === undefined ? {} : { fiber: options.fiber }),
    ...(options.onFiberSlice === undefined ? {} : { onFiberSlice: options.onFiberSlice }),
    ...(options.perCall === undefined
      ? {}
      : {
          perCall: options.perCall,
          epoch: createEpochState(options.perCallStats),
          ...(options.perCallStats === undefined
            ? {}
            : { perCallStats: options.perCallStats }),
        }),
    ...(options.tamper === undefined ? {} : { tamper: options.tamper }),
  };
  const entry = program.functions[entryFnId];
  if (entry?.isAsync === true) {
    return startAsync(context, entryFnId, args, [], undefined);
  }
  const frames = [makeFrame(context, entryFnId, args, -1)];
  try {
    const outcome = drive(context, { frames, capability: null });
    if (outcome.kind === 'return') return outcome.value;
  } catch (error) {
    releaseExecution(pool, frames);
    throw error;
  }
  releaseExecution(pool, frames);
  throw new TypeError('the VM entry function suspended unexpectedly');
}

/**
 * Executes one ephemeral fused handler (`M3.3a`). Steps run in order and use
 * the canonical `Int32` semantics of their `Op` handlers.
 */
function runDynamicSuperop(
  slots: SlotFile,
  code: Uint16Array,
  pc: number,
  spec: DynamicSuperopSpec,
): number {
  const base = pc + 1;
  let temps: unknown[] | undefined;
  const read = (arg: DynamicSuperopArg): unknown =>
    arg.kind === 'temp' ? temps![arg.index] : slots[code[base + arg.index]!];
  for (const step of spec.steps) {
    let value: unknown;
    if (step.op === Op.MOV) {
      value = read(step.inputs[0]!);
    } else {
      const left = read(step.inputs[0]!) as number;
      const right = read(step.inputs[1]!) as number;
      if (step.op === Op.ADD_I32) value = (left + right) | 0;
      else if (step.op === Op.SUB_I32) value = (left - right) | 0;
      else if (step.op === Op.MUL_I32) value = (left * right) | 0;
      else if (step.op === Op.IMUL32) value = Math.imul(left, right);
      else if (step.op === Op.BIT_AND) value = left & right;
      else if (step.op === Op.BIT_OR) value = left | right;
      else if (step.op === Op.BIT_XOR) value = left ^ right;
      else if (step.op === Op.SHL) value = left << right;
      else if (step.op === Op.SHR) value = left >> right;
      else if (step.op === Op.USHR) value = left >>> right;
      else throw new RangeError(`unsupported superop step ${String(step.op)}`);
    }
    if (step.dst.kind === 'temp') {
      temps ??= [];
      temps[step.dst.index] = value;
    } else {
      slots[code[base + step.dst.index]!] = value as never;
    }
  }
  return pc + 1 + spec.operands.length;
}

function makeFrame(
  context: RuntimeContext,
  fnId: number,
  fnArgs: readonly unknown[],
  retDst: number,
  thisVal: unknown = undefined,
  cells: readonly Cell[] = [],
  constructTarget: unknown = undefined,
  home: unknown = undefined,
  ctorClass: VmClassInstance | null = null,
): Frame {
  const fn = context.program.functions[fnId];
  if (fn === undefined) {
    throw new RangeError(`Unknown function id ${String(fnId)}`);
  }
  const slots: SlotFile =
    context.slotKind === 'int32'
      ? new Int32Array(fn.slotCount)
      : context.slotKind === 'float64'
        ? new Float64Array(fn.slotCount)
        : context.slotKind === 'mixed'
          ? makeMixedSlotFile(fn.slotCount)
          : context.slotKind === 'number'
            ? new Array<number>(fn.slotCount).fill(0)
            : new Array<unknown>(fn.slotCount).fill(undefined);
  const copied = Math.min(fnArgs.length, fn.paramCount);
  const entry = fn.nodes?.[0];
  const permutation = entry?.permutation;
  const entryCode =
    entry === undefined
      ? fn.code
      : context.pool === undefined
        ? entry.code
        : context.pool.acquire(fnId, 0);
  for (let i = 0; i < copied; i++) {
    slots[permutation === undefined ? i : permutation[i]!] = fnArgs[i]!;
  }
  const installed = Math.min(cells.length, fn.capturedSlots.length);
  for (let i = 0; i < installed; i++) {
    const logical = fn.capturedSlots[i]!;
    slots[permutation === undefined ? logical : permutation[logical]!] = cells[i];
  }
  const frame: Frame = {
    fn,
    fnId,
    nodeIndex: 0,
    code: entryCode,
    consts: entry?.consts ?? fn.consts,
    slots,
    pc: 0,
    retDst,
    thisVal,
    args: fnArgs,
    constructTarget,
    home,
    ctorClass,
    superCalled: false,
    awaited: false,
    hops: 0,
    visitedNodes: 1,
  };
  if (context.epoch !== undefined && context.perCall !== undefined) {
    beginPerCallFrame(context.epoch, context.perCall, frame, fnId);
  }
  return frame;
}

/**
 * Cross-node async handoff (`M4.2`). Only async frames that already executed an
 * `AWAIT` may hop, and only on the first visit to a node so loop back-edges and
 * repeated state-machine entries stay on the synchronous trampoline.
 */
function canHop(
  context: RuntimeContext,
  execution: Execution,
  frame: Frame,
  targetNode: number,
): boolean {
  const policy = context.asyncHops;
  if (policy === undefined || execution.capability === null) return false;
  if (frame.fn.isAsync !== true) return false;
  if (frame.awaited !== true && policy.allowPrelude !== true) return false;
  if ((frame.hops ?? 0) >= policy.budget) return false;
  if (targetNode === frame.nodeIndex || targetNode < 0 || targetNode >= 32) return false;
  return (((frame.visitedNodes ?? 1) >>> targetNode) & 1) === 0;
}

function markNodeVisited(frame: Frame, nodeIndex: number): void {
  if (nodeIndex >= 0 && nodeIndex < 32) {
    frame.visitedNodes = ((frame.visitedNodes ?? 1) | (1 << nodeIndex)) >>> 0;
  }
}

function suspendHop(
  context: RuntimeContext,
  execution: Execution,
  frame: Frame,
  fromNode: number,
): ExecutionOutcome {
  const policy = context.asyncHops!;
  frame.hops = (frame.hops ?? 0) + 1;
  context.onAsyncHop?.(frame.fnId, fromNode, frame.nodeIndex);
  const mechanism = ((frame.hops + policy.seed) & 1) as 0 | 1;
  return {
    kind: 'suspend',
    record: {
      kind: 'hop',
      frames: execution.frames,
      capability: execution.capability!,
      mechanism,
    },
  };
}

function drive(
  context: RuntimeContext,
  execution: Execution,
  pendingThrow?: { value: unknown },
): ExecutionOutcome {
  const program = context.program;
  const counters = context.counters;
  const objects = context.objects;
  const globals = context.globals;
  const globalLexical = context.globalLexical;
  const frames = execution.frames;

  const enter = (
    fnId: number,
    fnArgs: readonly unknown[],
    retDst: number,
    thisVal: unknown = undefined,
    cells: readonly Cell[] = [],
    constructTarget: unknown = undefined,
    home: unknown = undefined,
    ctorClass: VmClassInstance | null = null,
  ): Frame => {
    if (frames.length >= context.maxCallDepth) {
      throw new RangeError('Maximum call stack size exceeded');
    }
    const frame = makeFrame(context, fnId, fnArgs, retDst, thisVal, cells, constructTarget, home, ctorClass);
    frames.push(frame);
    return frame;
  };

  let frame = frames[frames.length - 1]!;
  let code = frame.code;
  let consts = frame.consts;
  let slots = frame.slots;
  let thisVal = frame.thisVal;
  let pc = frame.pc;
  const engineOf = (target: Frame): number =>
    target.fn.nodes?.[target.nodeIndex]?.engine ?? target.fn.engine ?? 0;
  let currentEngine = engineOf(frame);
  const fiberPolicy = context.fiber;
  let fiberLeft = fiberPolicy === undefined ? Number.POSITIVE_INFINITY : fiberPolicy.budget;
  const perCall = context.perCall;
  const readConst =
    perCall === undefined
      ? undefined
      : (index: number): unknown => readPerCallConstant(frame, index);
  /** Runs a maintenance/decoy slice when the safe-point predates the budget. */
  const sliceFiber = (): void => {
    if (fiberPolicy === undefined || fiberLeft > 0) return;
    if (frame.fn.isAsync === true) return;
    if (!isFiberSafePoint(frame.fn, frame.nodeIndex, pc)) return;
    const state = (execution.fiber ??= createFiberState(fiberPolicy));
    fiberLeft = runFiberSlice(state, state.budget - fiberLeft, context.onFiberSlice);
  };

  /** Rebinds the cached code/consts to `target`'s active mesh node. */
  const load = (target: Frame): void => {
    code = target.code;
    consts = target.consts;
    currentEngine = engineOf(target);
  };

  /** Switches `target` to another mesh node and re-binds the frame cursor. */
  const switchNode = (target: Frame, index: number): void => {
    if (index === target.nodeIndex) return;
    const pool = context.pool;
    const node = target.fn.nodes?.[index];
    if (node === undefined) {
      throw new RangeError(`Unknown mesh node ${String(index)}`);
    }
    if (context.perCall !== undefined) dropPerCallLut(target);
    const previousIndex = target.nodeIndex;
    const previous = target.fn.nodes?.[previousIndex];
    const remapped = remapSlots(target.slots, previous?.permutation, node.permutation);
    const nextCode =
      pool === undefined ? node.code : pool.acquire(target.fnId, index);
    if (remapped !== target.slots) {
      target.slots = remapped;
      slots = remapped;
    }
    target.nodeIndex = index;
    target.code = nextCode;
    target.consts = node.consts;
    code = nextCode;
    consts = node.consts;
    currentEngine = engineOf(target);
    if (context.asyncHops !== undefined) markNodeVisited(target, index);
    if (pool !== undefined) pool.release(target.fnId, previousIndex);
  };

  for (;;) {
    try {
      if (pendingThrow !== undefined) {
        const thrown = pendingThrow.value;
        pendingThrow = undefined;
        throw thrown;
      }
      for (;;) {
        fiberLeft--;
        const rawOp = code[pc]!;
        const logicalOp =
          context.engineMaps === undefined
            ? rawOp
            : (context.engineMaps[currentEngine]?.[rawOp] ?? rawOp);
        const superop = dynamicSuperopSpec(
          context.superops ?? context.program.superops,
          logicalOp,
        );
        if (superop !== undefined) {
          if (counters !== undefined) {
            counters[logicalOp] = (counters[logicalOp] ?? 0) + 1;
          }
          pc = runDynamicSuperop(slots, code, pc, superop);
          continue;
        }
        const op = logicalOp as Opcode;
        if (counters !== undefined) {
          counters[op] = (counters[op] ?? 0) + 1;
        }

        switch (op) {
          case Op.CONST: {
            slots[code[pc + 1]!] = (readConst === undefined
              ? consts[code[pc + 2]!]
              : readConst(code[pc + 2]!)) as number;
            pc += 3;
            break;
          }
          case Op.MOV: {
            slots[code[pc + 1]!] = slots[code[pc + 2]!] as number;
            pc += 3;
            break;
          }
          case Op.ADD_I32: {
            slots[code[pc + 1]!] =
              ((slots[code[pc + 2]!] as number) + (slots[code[pc + 3]!] as number)) | 0;
            pc += 4;
            break;
          }
          case Op.SUB_I32: {
            slots[code[pc + 1]!] =
              ((slots[code[pc + 2]!] as number) - (slots[code[pc + 3]!] as number)) | 0;
            pc += 4;
            break;
          }
          case Op.MUL_I32: {
            slots[code[pc + 1]!] =
              ((slots[code[pc + 2]!] as number) * (slots[code[pc + 3]!] as number)) | 0;
            pc += 4;
            break;
          }
          case Op.IMUL32: {
            slots[code[pc + 1]!] = Math.imul(
              slots[code[pc + 2]!] as number,
              slots[code[pc + 3]!] as number,
            );
            pc += 4;
            break;
          }
          case Op.BIT_AND: {
            slots[code[pc + 1]!] =
              (slots[code[pc + 2]!] as number) & (slots[code[pc + 3]!] as number);
            pc += 4;
            break;
          }
          case Op.BIT_OR: {
            slots[code[pc + 1]!] =
              (slots[code[pc + 2]!] as number) | (slots[code[pc + 3]!] as number);
            pc += 4;
            break;
          }
          case Op.BIT_XOR: {
            slots[code[pc + 1]!] =
              (slots[code[pc + 2]!] as number) ^ (slots[code[pc + 3]!] as number);
            pc += 4;
            break;
          }
          case Op.SHL: {
            slots[code[pc + 1]!] =
              (slots[code[pc + 2]!] as number) << (slots[code[pc + 3]!] as number);
            pc += 4;
            break;
          }
          case Op.SHR: {
            slots[code[pc + 1]!] =
              (slots[code[pc + 2]!] as number) >> (slots[code[pc + 3]!] as number);
            pc += 4;
            break;
          }
          case Op.USHR: {
            slots[code[pc + 1]!] =
              (slots[code[pc + 2]!] as number) >>> (slots[code[pc + 3]!] as number);
            pc += 4;
            break;
          }
          case Op.LT: {
            slots[code[pc + 1]!] =
              (slots[code[pc + 2]!] as number) < (slots[code[pc + 3]!] as number) ? true : false;
            pc += 4;
            break;
          }
          case Op.LTE: {
            slots[code[pc + 1]!] =
              (slots[code[pc + 2]!] as number) <= (slots[code[pc + 3]!] as number) ? true : false;
            pc += 4;
            break;
          }
          case Op.GT: {
            slots[code[pc + 1]!] =
              (slots[code[pc + 2]!] as number) > (slots[code[pc + 3]!] as number) ? true : false;
            pc += 4;
            break;
          }
          case Op.GTE: {
            slots[code[pc + 1]!] =
              (slots[code[pc + 2]!] as number) >= (slots[code[pc + 3]!] as number) ? true : false;
            pc += 4;
            break;
          }
          case Op.SEQ: {
            slots[code[pc + 1]!] =
              (slots[code[pc + 2]!] as number) === (slots[code[pc + 3]!] as number) ? true : false;
            pc += 4;
            break;
          }
          case Op.LEN: {
            const obj = objects[slots[code[pc + 2]!] as number] as { readonly length: number };
            slots[code[pc + 1]!] = obj.length;
            pc += 3;
            break;
          }
          case Op.LOAD_IDX: {
            const obj = objects[slots[code[pc + 2]!] as number] as ArrayLike<number>;
            const index = slots[code[pc + 3]!] as number;
            slots[code[pc + 1]!] = obj[index];
            pc += 4;
            break;
          }
          case Op.CALL_DIRECT: {
            const dst = code[pc + 1]!;
            const fnId = code[pc + 2]!;
            const argCount = code[pc + 3]!;
            const argStart = code[pc + 4]!;
            const callArgs: unknown[] = [];
            for (let i = 0; i < argCount; i++) {
              callArgs.push(slots[argStart + i]);
            }
            if (program.functions[fnId]?.isAsync === true) {
              slots[dst] = startAsync(context, fnId, callArgs, [], undefined);
              pc += 5;
              break;
            }
            frame.pc = pc + 5;
            frame = enter(fnId, callArgs, dst, undefined);
            load(frame);
            slots = frame.slots;
            thisVal = frame.thisVal;
            pc = 0;
            break;
          }
          case Op.CALL: {
            const dst = code[pc + 1]!;
            const callee = slots[code[pc + 2]!];
            const argCount = code[pc + 3]!;
            const argStart = code[pc + 4]!;
            const callArgs: unknown[] = [];
            for (let i = 0; i < argCount; i++) callArgs.push(slots[argStart + i]);
            const calleeMeta = closureMetaOf(callee);
            if (calleeMeta !== undefined) {
              const target = program.functions[calleeMeta.fnId];
              const boundThis = target?.isArrow === true ? calleeMeta.thisVal : undefined;
              if (target?.isAsync === true) {
                slots[dst] = startAsync(context, calleeMeta.fnId, callArgs, calleeMeta.cells, boundThis, calleeMeta.home);
                pc += 5;
                break;
              }
              frame.pc = pc + 5;
              frame = enter(calleeMeta.fnId, callArgs, dst, boundThis, calleeMeta.cells, undefined, calleeMeta.home);
              load(frame);
              slots = frame.slots;
              thisVal = frame.thisVal;
              pc = 0;
              break;
            }
            if (typeof callee !== 'function') {
              throw new TypeError(`${String(callee)} is not a function`);
            }
            slots[dst] = (callee as (...callArgs: unknown[]) => unknown).apply(undefined, callArgs);
            pc += 5;
            break;
          }
          case Op.CALL_ARGS: {
            const dst = code[pc + 1]!;
            const callee = slots[code[pc + 2]!];
            const thisArg = slots[code[pc + 3]!];
            const callArgs = slots[code[pc + 4]!] as unknown[];
            const calleeMeta = closureMetaOf(callee);
            if (calleeMeta !== undefined) {
              const target = program.functions[calleeMeta.fnId];
              const boundThis = target?.isArrow === true ? calleeMeta.thisVal : thisArg;
              if (target?.isAsync === true) {
                slots[dst] = startAsync(context, calleeMeta.fnId, callArgs, calleeMeta.cells, boundThis, calleeMeta.home);
                pc += 5;
                break;
              }
              frame.pc = pc + 5;
              frame = enter(calleeMeta.fnId, callArgs, dst, boundThis, calleeMeta.cells, undefined, calleeMeta.home);
              load(frame);
              slots = frame.slots;
              thisVal = frame.thisVal;
              pc = 0;
              break;
            }
            if (typeof callee !== 'function') {
              throw new TypeError(`${String(callee)} is not a function`);
            }
            slots[dst] = (callee as (...callArgs: unknown[]) => unknown).apply(thisArg, callArgs);
            pc += 5;
            break;
          }
          case Op.CALL_METHOD: {
            const dst = code[pc + 1]!;
            const receiver = slots[code[pc + 2]!];
            const key = slots[code[pc + 3]!] as PropertyKey;
            const argCount = code[pc + 4]!;
            const argStart = code[pc + 5]!;
            if (receiver === null || receiver === undefined) {
              throw new TypeError(`Cannot read properties of ${String(receiver)} (reading '${String(key)}')`);
            }
            const method = (receiver as Record<PropertyKey, unknown>)[key];
            const callArgs: unknown[] = [];
            for (let i = 0; i < argCount; i++) callArgs.push(slots[argStart + i]);
            const methodMeta = closureMetaOf(method);
            if (methodMeta !== undefined) {
              const target = program.functions[methodMeta.fnId];
              const callThis = target?.isArrow === true ? methodMeta.thisVal : receiver;
              if (target?.isAsync === true) {
                slots[dst] = startAsync(context, methodMeta.fnId, callArgs, methodMeta.cells, callThis, methodMeta.home);
                pc += 6;
                break;
              }
              frame.pc = pc + 6;
              frame = enter(methodMeta.fnId, callArgs, dst, callThis, methodMeta.cells, undefined, methodMeta.home);
              load(frame);
              slots = frame.slots;
              thisVal = frame.thisVal;
              pc = 0;
              break;
            }
            if (typeof method !== 'function') {
              throw new TypeError(`${String(key)} is not a function`);
            }
            slots[dst] = (method as (...callArgs: unknown[]) => unknown).apply(receiver, callArgs);
            pc += 6;
            break;
          }
          case Op.GET_THIS: {
            slots[code[pc + 1]!] = thisVal;
            pc += 2;
            break;
          }
          case Op.MAKE_FUNCTION: {
            slots[code[pc + 1]!] = createClosure(context, code[pc + 2]!, [], thisVal, frame.home);
            pc += 3;
            break;
          }
          case Op.CELL_NEW: {
            slots[code[pc + 1]!] = { value: slots[code[pc + 2]!] } satisfies Cell;
            pc += 3;
            break;
          }
          case Op.CELL_GET: {
            const cell = slots[code[pc + 2]!] as Cell;
            if (cell.value === TDZ) {
              throw new ReferenceError('Cannot access a binding before initialization');
            }
            slots[code[pc + 1]!] = cell.value;
            pc += 3;
            break;
          }
          case Op.CELL_SET: {
            const cell = slots[code[pc + 1]!] as Cell;
            cell.value = slots[code[pc + 2]!];
            pc += 3;
            break;
          }
          case Op.MAKE_CLOSURE: {
            const count = code[pc + 3]!;
            const start = code[pc + 4]!;
            const cells: Cell[] = [];
            for (let i = 0; i < count; i++) cells.push(slots[start + i] as Cell);
            slots[code[pc + 1]!] = createClosure(context, code[pc + 2]!, cells, thisVal, frame.home);
            pc += 5;
            break;
          }
          case Op.MAKE_CLASS: {
            const ctor = slots[code[pc + 2]!];
            const parent = slots[code[pc + 3]!];
            const name = (readConst === undefined
              ? consts[code[pc + 4]!]
              : readConst(code[pc + 4]!)) as string;
            if (parent !== null && !isVmClass(parent)) {
              throw new TypeError(`Class extends value ${String(parent)} is not a constructor or null`);
            }
            slots[code[pc + 1]!] = new VmClass(ctor as VmClosure | null, name, parent);
            pc += 5;
            break;
          }
          case Op.GET_SUPER: {
            const base = superBaseOf(frame.home);
            slots[code[pc + 1]!] = Reflect.get(base as object, slots[code[pc + 2]!] as PropertyKey, thisVal);
            pc += 3;
            break;
          }
          case Op.CALL_SUPER: {
            const dst = code[pc + 1]!;
            const base = superBaseOf(frame.home);
            const key = slots[code[pc + 2]!] as PropertyKey;
            const argCount = code[pc + 3]!;
            const argStart = code[pc + 4]!;
            const method = Reflect.get(base as object, key, thisVal);
            const callArgs: unknown[] = [];
            for (let i = 0; i < argCount; i++) callArgs.push(slots[argStart + i]);
            const methodMeta = closureMetaOf(method);
            if (methodMeta !== undefined) {
              const target = program.functions[methodMeta.fnId];
              const callThis = target?.isArrow === true ? methodMeta.thisVal : thisVal;
              if (target?.isAsync === true) {
                slots[dst] = startAsync(context, methodMeta.fnId, callArgs, methodMeta.cells, callThis, methodMeta.home);
                pc += 5;
                break;
              }
              frame.pc = pc + 5;
              frame = enter(methodMeta.fnId, callArgs, dst, callThis, methodMeta.cells, undefined, methodMeta.home);
              load(frame);
              slots = frame.slots;
              thisVal = frame.thisVal;
              pc = 0;
              break;
            }
            if (typeof method !== 'function') {
              throw new TypeError(`${String(key)} is not a function`);
            }
            slots[dst] = (method as (...callArgs: unknown[]) => unknown).apply(thisVal, callArgs);
            pc += 5;
            break;
          }
          case Op.SUPER_CALL: {
            const dst = code[pc + 1]!;
            const argCount = code[pc + 2]!;
            const argStart = code[pc + 3]!;
            const owner = frame.ctorClass;
            if (owner === null) {
              throw new TypeError('super() is only valid in a derived constructor');
            }
            if (frame.superCalled) {
              throw new ReferenceError('Super constructor may only be called once');
            }
            frame.superCalled = true;
            if (owner.parent === null) {
              throw new TypeError('super() is only valid in a derived constructor');
            }
            let target: VmClassInstance | null = owner.parent;
            while (target !== null && target.ctor === null) target = target.parent;
            if (target === null || target.ctor === null) {
              slots[dst] = thisVal;
              pc += 4;
              break;
            }
            const targetCtor = classCtorMetaOf(target.ctor);
            const callArgs: unknown[] = [];
            for (let i = 0; i < argCount; i++) callArgs.push(slots[argStart + i]);
            frame.pc = pc + 4;
            frame = enter(
              targetCtor.fnId,
              callArgs,
              dst,
              thisVal,
              targetCtor.cells,
              thisVal,
              targetCtor.home,
              target,
            );
            load(frame);
            slots = frame.slots;
            thisVal = frame.thisVal;
            pc = 0;
            break;
          }
          case Op.SUPER_CALL_ARGS: {
            const dst = code[pc + 1]!;
            const callArgs = slots[code[pc + 2]!] as unknown[];
            const owner = frame.ctorClass;
            if (owner === null) {
              throw new TypeError('super() is only valid in a derived constructor');
            }
            if (frame.superCalled) {
              throw new ReferenceError('Super constructor may only be called once');
            }
            frame.superCalled = true;
            if (owner.parent === null) {
              throw new TypeError('super() is only valid in a derived constructor');
            }
            let target: VmClassInstance | null = owner.parent;
            while (target !== null && target.ctor === null) target = target.parent;
            if (target === null || target.ctor === null) {
              slots[dst] = thisVal;
              pc += 3;
              break;
            }
            const targetCtor = classCtorMetaOf(target.ctor);
            frame.pc = pc + 3;
            frame = enter(
              targetCtor.fnId,
              callArgs,
              dst,
              thisVal,
              targetCtor.cells,
              thisVal,
              targetCtor.home,
              target,
            );
            load(frame);
            slots = frame.slots;
            thisVal = frame.thisVal;
            pc = 0;
            break;
          }
          case Op.SET_THIS: {
            const value = slots[code[pc + 1]!];
            if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
              throw new TypeError('Super constructor must return an object');
            }
            thisVal = value;
            frame.thisVal = value;
            if (frame.constructTarget !== undefined) frame.constructTarget = value;
            pc += 2;
            break;
          }
          case Op.SET_HOME: {
            const closure = slots[code[pc + 1]!];
            const meta = closureMetaOf(closure);
            if (meta !== undefined) meta.home = slots[code[pc + 2]!];
            pc += 3;
            break;
          }
          case Op.GET_ARGS: {
            frame.argsObject ??= createArgumentsObject(frame.args);
            slots[code[pc + 1]!] = frame.argsObject;
            pc += 2;
            break;
          }
          case Op.REQUIRE_OBJECT: {
            const value = slots[code[pc + 1]!];
            if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
              throw new TypeError(`Iterator result ${String(value)} is not an object`);
            }
            pc += 2;
            break;
          }
          case Op.REST_ARGS: {
            slots[code[pc + 1]!] = frame.args.slice(code[pc + 2]!);
            pc += 3;
            break;
          }
          case Op.ARRAY_REST: {
            slots[code[pc + 1]!] = sliceArrayRest(slots[code[pc + 2]!], code[pc + 3]!);
            pc += 4;
            break;
          }
          case Op.OBJECT_REST: {
            slots[code[pc + 1]!] = collectObjectRest(
              slots[code[pc + 2]!],
              slots[code[pc + 3]!] as readonly unknown[],
            );
            pc += 4;
            break;
          }
          case Op.NEW_REGEXP: {
            slots[code[pc + 1]!] = new RegExp(
              (readConst === undefined
                ? consts[code[pc + 2]!]
                : readConst(code[pc + 2]!)) as string,
              (readConst === undefined
                ? consts[code[pc + 3]!]
                : readConst(code[pc + 3]!)) as string,
            );
            pc += 4;
            break;
          }
          case Op.NEW: {
            const dst = code[pc + 1]!;
            const ctor = slots[code[pc + 2]!];
            const argCount = code[pc + 3]!;
            const argStart = code[pc + 4]!;
            const callArgs: unknown[] = [];
            for (let i = 0; i < argCount; i++) callArgs.push(slots[argStart + i]);
            if (closureMetaOf(ctor) !== undefined) {
              throw new TypeError('constructing virtualized functions is not supported yet');
            }
            if (isVmClass(ctor)) {
              const instance = Object.create(ctor.prototype) as object;
              let owner: VmClassInstance | null = ctor;
              while (owner !== null && owner.ctor === null) owner = owner.parent;
              if (owner === null || owner.ctor === null) {
                slots[dst] = instance;
                pc += 5;
                break;
              }
              const ownerMeta = classCtorMetaOf(owner.ctor);
              frame.pc = pc + 5;
              frame = enter(
                ownerMeta.fnId,
                callArgs,
                dst,
                instance,
                ownerMeta.cells,
                instance,
                ownerMeta.home,
                owner,
              );
              load(frame);
              slots = frame.slots;
              thisVal = frame.thisVal;
              pc = 0;
              break;
            }
            if (typeof ctor !== 'function') {
              throw new TypeError(`${String(ctor)} is not a constructor`);
            }
            slots[dst] = Reflect.construct(ctor as new (...args: unknown[]) => unknown, callArgs);
            pc += 5;
            break;
          }
          case Op.NEW_ARGS: {
            const dst = code[pc + 1]!;
            const ctor = slots[code[pc + 2]!];
            const callArgs = slots[code[pc + 3]!] as unknown[];
            if (closureMetaOf(ctor) !== undefined) {
              throw new TypeError('constructing virtualized functions is not supported yet');
            }
            if (isVmClass(ctor)) {
              const instance = Object.create(ctor.prototype) as object;
              let owner: VmClassInstance | null = ctor;
              while (owner !== null && owner.ctor === null) owner = owner.parent;
              if (owner === null || owner.ctor === null) {
                slots[dst] = instance;
                pc += 4;
                break;
              }
              const ownerMeta = classCtorMetaOf(owner.ctor);
              frame.pc = pc + 4;
              frame = enter(
                ownerMeta.fnId,
                callArgs,
                dst,
                instance,
                ownerMeta.cells,
                instance,
                ownerMeta.home,
                owner,
              );
              load(frame);
              slots = frame.slots;
              thisVal = frame.thisVal;
              pc = 0;
              break;
            }
            if (typeof ctor !== 'function') {
              throw new TypeError(`${String(ctor)} is not a constructor`);
            }
            slots[dst] = Reflect.construct(ctor as new (...args: unknown[]) => unknown, callArgs);
            pc += 4;
            break;
          }
          case Op.JMP: {
            pc = code[pc + 1]!;
            break;
          }
          case Op.MESH_JUMP: {
            const targetNode = code[pc + 1]!;
            const targetPc = code[pc + 2]!;
            const fromNode = frame.nodeIndex;
            const hop = canHop(context, execution, frame, targetNode);
            switchNode(frame, targetNode);
            frame.pc = targetPc;
            pc = targetPc;
            sliceFiber();
            if (hop) return suspendHop(context, execution, frame, fromNode);
            break;
          }
          case Op.CHAOS_JUMP: {
            const edge = frame.fn.chaos?.[code[pc + 1]!];
            const nodes = frame.fn.nodes;
            if (edge === undefined || nodes === undefined || nodes.length === 0) {
              throw new RangeError(`Unknown chaos edge ${String(code[pc + 1])}`);
            }
            let moved = frame.slots;
            let route = code[pc + 2]! >>> 0;
            for (const hop of edge.hops) {
              const result = runChaosHop(
                hop.engine,
                moved,
                hop.ticket,
                route,
                hop.prog,
                context.chaosPlans?.get(hop.engine),
              );
              moved = result.slots;
              route = result.out32;
            }
            const targetIndex = (route >>> 16) % nodes.length;
            const target = nodes[targetIndex]!;
            if (target.code.length === 0) {
              throw new RangeError(`Empty chaos target node ${String(targetIndex)}`);
            }
            const previousIndex = frame.nodeIndex;
            const hop = canHop(context, execution, frame, targetIndex);
            const pool = context.pool;
            if (context.perCall !== undefined) dropPerCallLut(frame);
            const crossNode = targetIndex !== previousIndex;
            const nextCode = !crossNode
              ? frame.code
              : pool === undefined
                ? target.code
                : pool.acquire(frame.fnId, targetIndex);
            // The final hop already left slots in the target node's layout, so
            // this transfer deliberately skips `switchNode`'s remap.
            frame.slots = moved;
            slots = moved;
            frame.nodeIndex = targetIndex;
            frame.code = nextCode;
            frame.consts = target.consts;
            code = nextCode;
            consts = target.consts;
            currentEngine = engineOf(frame);
            if (context.asyncHops !== undefined) markNodeVisited(frame, targetIndex);
            if (pool !== undefined && crossNode) pool.release(frame.fnId, previousIndex);
            pc = (route & 0xffff) % target.code.length;
            frame.pc = pc;
            sliceFiber();
            if (hop) return suspendHop(context, execution, frame, previousIndex);
            break;
          }
          case Op.JMP_IF_FALSE: {
            pc = slots[code[pc + 1]!] ? pc + 3 : code[pc + 2]!;
            break;
          }
          case Op.JLT: {
            pc =
              (slots[code[pc + 1]!] as number) < (slots[code[pc + 2]!] as number)
                ? pc + 4
                : code[pc + 3]!;
            break;
          }
          case Op.JGT: {
            pc =
              (slots[code[pc + 1]!] as number) > (slots[code[pc + 2]!] as number)
                ? pc + 4
                : code[pc + 3]!;
            break;
          }
          case Op.JSEQ: {
            pc =
              (slots[code[pc + 1]!] as number) === (slots[code[pc + 2]!] as number)
                ? pc + 4
                : code[pc + 3]!;
            break;
          }
          case Op.JBITNZ: {
            pc =
              ((slots[code[pc + 1]!] as number) & (slots[code[pc + 2]!] as number)) !== 0
                ? code[pc + 3]!
                : pc + 4;
            break;
          }
          case Op.XOR_USHR: {
            const dst = code[pc + 1]!;
            const value = slots[dst] as number;
            slots[dst] = value ^ (value >>> (slots[code[pc + 2]!] as number));
            pc += 3;
            break;
          }
          case Op.ROTL: {
            const dst = code[pc + 1]!;
            const value = slots[dst] as number;
            const k = (slots[code[pc + 2]!] as number) & 31;
            slots[dst] = (value << k) | (value >>> ((32 - k) & 31));
            pc += 3;
            break;
          }
          case Op.ADD_JMP: {
            const dst = code[pc + 1]!;
            slots[dst] = ((slots[dst] as number) + (slots[code[pc + 2]!] as number)) | 0;
            pc = code[pc + 3]!;
            break;
          }
          case Op.RET: {
            let value = slots[code[pc + 1]!];
            if (frame.constructTarget !== undefined) {
              const objectLike = value !== null && (typeof value === 'object' || typeof value === 'function');
              if (!objectLike) value = frame.constructTarget;
            }
            frames.pop();
            releaseFramePerCall(frame);
            context.pool?.release(frame.fnId, frame.nodeIndex);
            const caller = frames[frames.length - 1];
            if (caller === undefined) {
              if (execution.capability !== null) {
                execution.capability.resolve(value);
                return { kind: 'settled' };
              }
              return { kind: 'return', value };
            }
            caller.slots[frame.retDst] = value;
            if (context.pool !== undefined && caller.fn.nodes !== undefined) {
              caller.code = context.pool.ensureNode(caller.fnId, caller.nodeIndex);
            }
            frame = caller;
            load(caller);
            slots = caller.slots;
            thisVal = caller.thisVal;
            pc = caller.pc;
            break;
          }
          case Op.AWAIT: {
            const dst = code[pc + 1]!;
            const promise = slots[code[pc + 2]!];
            const resumePc = code[pc + 3]!;
            const capability = execution.capability;
            if (capability === null) {
              throw new TypeError('await outside an async function');
            }
            frame.pc = resumePc;
            frame.awaited = true;
            return {
              kind: 'suspend',
              record: {
                kind: 'await',
                frames,
                frame,
                dst,
                awaitPc: pc,
                resumePc,
                promise,
                capability,
              },
            };
          }
          case Op.ADD_ANY: {
            slots[code[pc + 1]!] = addAny(slots[code[pc + 2]!], slots[code[pc + 3]!]);
            pc += 4;
            break;
          }
          case Op.SUB_ANY: {
            slots[code[pc + 1]!] = subtractAny(slots[code[pc + 2]!], slots[code[pc + 3]!]);
            pc += 4;
            break;
          }
          case Op.MUL_ANY: {
            slots[code[pc + 1]!] = multiplyAny(slots[code[pc + 2]!], slots[code[pc + 3]!]);
            pc += 4;
            break;
          }
          case Op.DIV_ANY: {
            slots[code[pc + 1]!] = divideAny(slots[code[pc + 2]!], slots[code[pc + 3]!]);
            pc += 4;
            break;
          }
          case Op.MOD_ANY: {
            slots[code[pc + 1]!] = moduloAny(slots[code[pc + 2]!], slots[code[pc + 3]!]);
            pc += 4;
            break;
          }
          case Op.POW_ANY: {
            slots[code[pc + 1]!] = powerAny(slots[code[pc + 2]!], slots[code[pc + 3]!]);
            pc += 4;
            break;
          }
          case Op.EQ: {
            slots[code[pc + 1]!] = looseEquals(slots[code[pc + 2]!], slots[code[pc + 3]!]);
            pc += 4;
            break;
          }
          case Op.NEQ: {
            slots[code[pc + 1]!] = !looseEquals(slots[code[pc + 2]!], slots[code[pc + 3]!]);
            pc += 4;
            break;
          }
          case Op.SNEQ: {
            slots[code[pc + 1]!] = strictNotEquals(slots[code[pc + 2]!], slots[code[pc + 3]!]);
            pc += 4;
            break;
          }
          case Op.NEG: {
            slots[code[pc + 1]!] = -(slots[code[pc + 2]!] as number);
            pc += 3;
            break;
          }
          case Op.POS: {
            slots[code[pc + 1]!] = +(slots[code[pc + 2]!] as number);
            pc += 3;
            break;
          }
          case Op.NOT: {
            slots[code[pc + 1]!] = !slots[code[pc + 2]!];
            pc += 3;
            break;
          }
          case Op.BIT_NOT: {
            slots[code[pc + 1]!] = ~(slots[code[pc + 2]!] as number);
            pc += 3;
            break;
          }
          case Op.TYPEOF: {
            const value = slots[code[pc + 2]!];
            if (value === TDZ) {
              throw new ReferenceError('Cannot access a binding before initialization');
            }
            slots[code[pc + 1]!] = isVmClass(value) ? 'function' : typeof value;
            pc += 3;
            break;
          }
          case Op.LOAD_GLOBAL: {
            slots[code[pc + 1]!] = loadGlobalValue(
              globals,
              globalLexical,
              (readConst === undefined
                ? consts[code[pc + 2]!]
                : readConst(code[pc + 2]!)) as string,
            );
            pc += 3;
            break;
          }
          case Op.STORE_GLOBAL: {
            storeGlobalValue(
              globals,
              globalLexical,
              (readConst === undefined
                ? consts[code[pc + 1]!]
                : readConst(code[pc + 1]!)) as string,
              slots[code[pc + 2]!],
              code[pc + 3]! !== 0,
            );
            pc += 4;
            break;
          }
          case Op.TYPEOF_GLOBAL: {
            slots[code[pc + 1]!] = typeofGlobalValue(
              globals,
              globalLexical,
              (readConst === undefined
                ? consts[code[pc + 2]!]
                : readConst(code[pc + 2]!)) as string,
            );
            pc += 3;
            break;
          }
          case Op.LOAD_UNINIT: {
            slots[code[pc + 1]!] = TDZ;
            pc += 2;
            break;
          }
          case Op.CHECK_TDZ: {
            if (slots[code[pc + 1]!] === TDZ) {
              throw new ReferenceError('Cannot access a binding before initialization');
            }
            pc += 2;
            break;
          }
          case Op.INC: {
            const target = code[pc + 1]!;
            slots[target] = stepNumeric(slots[target], 1);
            pc += 2;
            break;
          }
          case Op.DEC: {
            const target = code[pc + 1]!;
            slots[target] = stepNumeric(slots[target], -1);
            pc += 2;
            break;
          }
          case Op.POST_INC: {
            const dst = code[pc + 1]!;
            const src = code[pc + 2]!;
            const old = toNumeric(slots[src]);
            const next = typeof old === 'bigint' ? old + 1n : old + 1;
            if (dst !== src) slots[dst] = old;
            slots[src] = next;
            pc += 3;
            break;
          }
          case Op.POST_DEC: {
            const dst = code[pc + 1]!;
            const src = code[pc + 2]!;
            const old = toNumeric(slots[src]);
            const next = typeof old === 'bigint' ? old - 1n : old - 1;
            if (dst !== src) slots[dst] = old;
            slots[src] = next;
            pc += 3;
            break;
          }
          case Op.THROW: {
            throw slots[code[pc + 1]!];
          }
          case Op.OBJ_NEW: {
            slots[code[pc + 1]!] = {};
            pc += 2;
            break;
          }
          case Op.OBJ_SPREAD: {
            copyDataProperties(
              slots[code[pc + 1]!] as Record<PropertyKey, unknown>,
              slots[code[pc + 2]!],
            );
            pc += 3;
            break;
          }
          case Op.ARR_NEW: {
            const count = code[pc + 2]!;
            const start = code[pc + 3]!;
            const array: unknown[] = [];
            for (let i = 0; i < count; i++) array.push(slots[start + i]);
            slots[code[pc + 1]!] = array;
            pc += 4;
            break;
          }
          case Op.ARR_PUSH: {
            (slots[code[pc + 1]!] as unknown[]).push(slots[code[pc + 2]!]);
            pc += 3;
            break;
          }
          case Op.GET_PROP: {
            const target = slots[code[pc + 2]!];
            const key = slots[code[pc + 3]!] as PropertyKey;
            if (target === null || target === undefined) {
              throw new TypeError(`Cannot read properties of ${String(target)} (reading '${String(key)}')`);
            }
            slots[code[pc + 1]!] = (target as Record<PropertyKey, unknown>)[key];
            pc += 4;
            break;
          }
          case Op.SET_PROP: {
            const target = slots[code[pc + 1]!];
            const key = slots[code[pc + 2]!] as PropertyKey;
            const value = slots[code[pc + 3]!];
            const strict = code[pc + 4]! !== 0;
            if (!Reflect.set(target as object, key, value) && strict) {
              throw new TypeError(`Cannot assign to read only property '${String(key)}'`);
            }
            pc += 5;
            break;
          }
          case Op.DEL_PROP: {
            const target = slots[code[pc + 2]!];
            const key = slots[code[pc + 3]!] as PropertyKey;
            const strict = code[pc + 4]! !== 0;
            if (target === null || target === undefined) {
              throw new TypeError('Cannot convert undefined or null to object');
            }
            const deleted = Reflect.deleteProperty(Object(target) as object, key);
            if (!deleted && strict) {
              throw new TypeError(`Cannot delete property '${String(key)}'`);
            }
            slots[code[pc + 1]!] = deleted;
            pc += 5;
            break;
          }
          case Op.IN: {
            const key = slots[code[pc + 2]!] as PropertyKey;
            const target = slots[code[pc + 3]!];
            slots[code[pc + 1]!] = Reflect.has(target as object, key);
            pc += 4;
            break;
          }
          default: {
            assertNever(op);
          }
        }
      }
    } catch (thrown) {
      for (;;) {
        const blockId = blockIdAt(frame.fn, frame.nodeIndex, pc);
        const handler =
          blockId === undefined ? undefined : handlerAt(frame.fn, frame.nodeIndex, blockId);
        if (handler !== undefined) {
          if (handler.catchNode !== undefined && handler.catchNode !== frame.nodeIndex) {
            switchNode(frame, handler.catchNode);
          }
          if (handler.catchSlot !== null) slots[handler.catchSlot] = thrown;
          pc = handler.catchOffset;
          break;
        }
        frames.pop();
        releaseFramePerCall(frame);
        context.pool?.release(frame.fnId, frame.nodeIndex);
        const caller = frames[frames.length - 1];
        if (caller === undefined) {
          if (execution.capability !== null) {
            execution.capability.reject(thrown);
            return { kind: 'settled' };
          }
          throw thrown;
        }
        if (context.pool !== undefined && caller.fn.nodes !== undefined) {
          caller.code = context.pool.ensureNode(caller.fnId, caller.nodeIndex);
        }
        frame = caller;
        load(caller);
        slots = caller.slots;
        thisVal = caller.thisVal;
        pc = caller.pc > 0 ? caller.pc - 1 : 0;
      }
      continue;
    }
  }
}

function scheduleResume(context: RuntimeContext, record: SuspendRecord): void {
  if (record.kind === 'hop') {
    const resume = () => resumeHop(context, record);
    if (record.mechanism === 0 && typeof queueMicrotask === 'function') {
      queueMicrotask(resume);
    } else {
      Promise.resolve().then(resume);
    }
    return;
  }
  Promise.resolve(record.promise).then(
    (value) => {
      resumeAsync(context, record, true, value);
    },
    (reason: unknown) => {
      resumeAsync(context, record, false, reason);
    },
  );
}

/** Re-enters a suspended execution after an async mesh handoff (`M4.2`). */
function resumeHop(context: RuntimeContext, record: SuspendRecord & { kind: 'hop' }): void {
  const execution: Execution = { frames: record.frames, capability: record.capability };
  try {
    const outcome = drive(context, execution);
    if (outcome.kind === 'suspend') scheduleResume(context, outcome.record);
  } catch (error) {
    releaseExecution(context.pool, record.frames);
    record.capability.reject(error);
  }
}

function resumeAsync(
  context: RuntimeContext,
  record: AwaitSuspendRecord,
  fulfilled: boolean,
  value: unknown,
): void {
  if (fulfilled) {
    record.frame.pc = record.resumePc;
    record.frame.slots[record.dst] = value;
  } else {
    // Rejections re-raise at the `AWAIT` instruction so the function's own
    // try/catch handlers can see them.
    record.frame.pc = record.awaitPc;
  }
  if (context.pool !== undefined && record.frame.fn.nodes !== undefined) {
    record.frame.code = context.pool.ensureNode(record.frame.fnId, record.frame.nodeIndex);
  }
  const execution: Execution = { frames: record.frames, capability: record.capability };
  try {
    const outcome = fulfilled
      ? drive(context, execution)
      : drive(context, execution, { value });
    if (outcome.kind === 'suspend') scheduleResume(context, outcome.record);
  } catch (error) {
    releaseExecution(context.pool, record.frames);
    record.capability.reject(error);
  }
}

/**
 * Starts an async call. The body runs synchronously up to its first `await`,
 * which keeps the sync prefix synchronous (`INV-T1`), and then continues from
 * promise reactions.
 */
function startAsync(
  context: RuntimeContext,
  fnId: number,
  fnArgs: readonly unknown[],
  cells: readonly Cell[],
  thisVal: unknown,
  home: unknown = undefined,
): Promise<unknown> {
  let resolve: ((value: unknown) => void) | undefined;
  let reject: ((reason: unknown) => void) | undefined;
  const promise = new Promise<unknown>((resolveFn, rejectFn) => {
    resolve = resolveFn;
    reject = rejectFn;
  });
  const capability: AsyncCapability = { promise, resolve: resolve!, reject: reject! };
  const frames = [makeFrame(context, fnId, fnArgs, -1, thisVal, cells, undefined, home)];
  try {
    const outcome = drive(context, { frames, capability });
    if (outcome.kind === 'suspend') scheduleResume(context, outcome.record);
  } catch (error) {
    releaseExecution(context.pool, frames);
    capability.reject(error);
  }
  return promise;
}
