import { DEFAULT_MAX_CALL_DEPTH } from '../options.js';
import { Op, type Opcode } from './isa.js';

export interface VmBlockStart {
  readonly id: number;
  readonly offset: number;
}

export interface VmHandler {
  readonly tryStart: number;
  readonly tryEnd: number;
  readonly catchOffset: number;
  readonly catchSlot: number | null;
}

export interface VmFunction {
  code: Uint16Array;
  consts: readonly unknown[];
  slotCount: number;
  /** Slots 0..paramCount-1 hold arguments on entry. */
  paramCount: number;
  /** Slots where captured cells are installed when the frame is created. */
  capturedSlots: readonly number[];
  /** Block starts, sorted by word offset. */
  blocks?: readonly VmBlockStart[];
  /** Catch handlers; innermost first when ranges are identical. */
  handlers?: readonly VmHandler[];
  /** True when calls run on a resumable async execution. */
  isAsync?: boolean;
  /** True for arrow functions, which use the `this` captured at creation. */
  isArrow?: boolean;
}

export interface VmProgram {
  functions: readonly VmFunction[];
}

export type SlotFile = unknown[] | Float64Array | Int32Array;

interface Frame {
  fn: VmFunction;
  slots: SlotFile;
  pc: number;
  retDst: number;
  thisVal: unknown;
  /** Incoming arguments, retained for rest parameters. */
  args: readonly unknown[];
  /** Lazily built strict `arguments` object, stable for the frame's lifetime. */
  argsObject?: Record<PropertyKey, unknown>;
  /** Instance created by `new`; a constructor return value replaces it only when object-like. */
  constructTarget: unknown;
  /** Home object for `super` lookups (class prototype, class value, or an arrow's inherited home). */
  home: unknown;
  /** Class whose constructor this frame is running, so `super()` can find the parent. */
  ctorClass: VmClass | null;
  /** Guards against calling `super()` twice in one constructor. */
  superCalled: boolean;
}

interface AsyncCapability {
  readonly promise: Promise<unknown>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
}

/**
 * One VM call stack. Async calls get their own execution, so a suspension ends
 * only the frames of that call instead of unwinding the caller's stack.
 */
interface Execution {
  readonly frames: Frame[];
  readonly capability: AsyncCapability | null;
}

interface SuspendRecord {
  readonly frames: Frame[];
  readonly frame: Frame;
  readonly dst: number;
  /** Address of the `AWAIT` instruction, used to find handlers on rejection. */
  readonly awaitPc: number;
  readonly resumePc: number;
  readonly promise: unknown;
  readonly capability: AsyncCapability;
}

type ExecutionOutcome =
  | { kind: 'return'; value: unknown }
  | { kind: 'settled' }
  | { kind: 'suspend'; record: SuspendRecord };

interface RuntimeContext {
  program: VmProgram;
  maxCallDepth: number;
  counters: Uint32Array | undefined;
  objects: readonly unknown[];
  globals: Record<string, unknown>;
  globalLexical: Map<string, GlobalCell>;
  slotKind: SlotKind;
}

/**
 * Metadata behind a VM function value. VM functions are real JS functions so
 * native APIs can call them; the metadata lives in a WeakMap so the function's
 * own properties stay untouched.
 */
export interface VmClosureMeta {
  readonly fnId: number;
  readonly cells: readonly Cell[];
  /** Creation-time `this`, used when this closure is an arrow function. */
  readonly thisVal: unknown;
  /** Home object for `super`, set when the closure is installed as a method. */
  home: unknown;
  readonly context: RuntimeContext;
}

/** A VM function value: a native callable carrying metadata in `CLOSURE_META`. */
export type VmClosure = Function;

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
  const fn = context.program.functions[meta.fnId];
  if (fn === undefined) {
    throw new RangeError(`Unknown function id ${String(meta.fnId)}`);
  }
  const callThis = fn.isArrow === true ? meta.thisVal : thisArg;
  if (fn.isAsync === true) {
    return startAsync(context, meta.fnId, args, meta.cells, callThis, meta.home);
  }
  const frame = makeFrame(context, meta.fnId, args, -1, callThis, meta.cells, undefined, meta.home);
  const outcome = drive(context, { frames: [frame], capability: null });
  if (outcome.kind === 'return') return outcome.value;
  throw new TypeError('a virtualized function suspended unexpectedly');
}

const VM_CLASSES = new WeakSet<object>();

function isVmClass(value: unknown): value is VmClass {
  return typeof value === 'object' && value !== null && VM_CLASSES.has(value);
}

/** `super` looks up on the home object's prototype; a root class uses Function.prototype. */
function superBaseOf(home: unknown): object | null {
  if (home === null || home === undefined) {
    throw new TypeError("'super' keyword unexpected here");
  }
  const base = Object.getPrototypeOf(home as object) as object | null;
  if (isVmClass(home) && base === VmClass.prototype) return Function.prototype;
  return base;
}

/**
 * Builds a strict-mode `arguments` object: an index snapshot with `length`, the
 * array iterator and a poisoned `callee`. It is not an Arguments exotic, so
 * `Object.prototype.toString` reports `[object Object]` and parameters do not
 * alias the indices.
 */
function createArgumentsObject(args: readonly unknown[]): Record<PropertyKey, unknown> {
  const result: Record<PropertyKey, unknown> = {};
  for (let index = 0; index < args.length; index++) {
    Object.defineProperty(result, String(index), {
      value: args[index],
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  Object.defineProperty(result, 'length', {
    value: args.length,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(result, Symbol.iterator, {
    value: Array.prototype.values,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  const poison = (): never => {
    throw new TypeError(
      "'caller', 'callee', and 'arguments' properties may not be accessed on strict mode functions",
    );
  };
  Object.defineProperty(result, 'callee', {
    get: poison,
    set: poison,
    enumerable: false,
    configurable: false,
  });
  return result;
}

/**
 * Object spread copies own enumerable keys in own-key order (strings, then
 * symbols) and creates data properties, so a source's own `__proto__` key stays
 * an ordinary key. `null`/`undefined` sources are skipped.
 */
function copyDataProperties(target: Record<PropertyKey, unknown>, source: unknown): void {
  if (source === null || source === undefined) return;
  const from = Object(source) as Record<PropertyKey, unknown>;
  for (const key of Reflect.ownKeys(from)) {
    const descriptor = Object.getOwnPropertyDescriptor(from, key);
    if (descriptor === undefined || !descriptor.enumerable) continue;
    Object.defineProperty(target, key, {
      value: from[key],
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
}

/**
 * A class value: the optional VM constructor closure plus the prototype that
 * `new` instances inherit from. `prototype` and `name` are real properties so
 * `GET_PROP`/`SET_PROP` reach them without extra opcodes.
 *
 * The value's own [[Prototype]] is rewired for static inheritance, so
 * `instanceof VmClass` no longer identifies one. A module-local WeakSet is the
 * brand instead.
 */
export class VmClass {
  readonly prototype: Record<PropertyKey, unknown>;

  constructor(
    readonly ctor: VmClosure | null,
    readonly name: string,
    readonly parent: VmClass | null = null,
  ) {
    VM_CLASSES.add(this);
    const prototype: Record<PropertyKey, unknown> = {};
    if (parent !== null) Object.setPrototypeOf(prototype, parent.prototype);
    Object.defineProperty(prototype, 'constructor', {
      value: this,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    this.prototype = prototype;
    // Static members inherit through the class value's own prototype chain.
    if (parent !== null) Object.setPrototypeOf(this, parent);
  }
}

/** Mutable 1-slot box for a captured binding. */
export interface Cell {
  value: unknown;
}

/**
 * `general` is the production model: JS values, missing parameters as `undefined`.
 * The typed kinds exist only to measure representation alternatives on numeric
 * programs, and `int32` cannot represent uint32 results of `>>>` at all.
 */
export type SlotKind = 'general' | 'number' | 'mixed' | 'float64' | 'int32';

export interface VmRunOptions {
  maxCallDepth?: number;
  /** Optional per-opcode execution counters; omit to keep the timed path clean. */
  counters?: Uint32Array;
  /** Numeric slot backing store. */
  slotKind?: SlotKind;
  /** Object side-table targeted by `LEN`/`LOAD_IDX` handle operands. */
  objects?: readonly unknown[];
  /** Global object used by `LOAD_GLOBAL`/`STORE_GLOBAL`/`TYPEOF_GLOBAL`. Default: `globalThis`. */
  globals?: Record<string, unknown>;
  /** Script-level lexical environment for top-level `let`/`const`/`class`. */
  globalLexical?: Map<string, GlobalCell>;
}

export interface GlobalCell {
  value: unknown;
  const: boolean;
}

/** Sentinel for a `let`/`const` binding that exists but is not initialized yet. */
const TDZ: unique symbol = Symbol('vmify.tdz');

/**
 * Runs `entryFnId` to completion on a heap-allocated frame stack.
 *
 * Slot files are numeric; objects reach the VM through the `objects` side table,
 * so the element kind stays dense. That is the shape the G-1 ratio measures.
 */
export function runVm(
  program: VmProgram,
  entryFnId: number,
  args: readonly unknown[] = [],
  options: VmRunOptions = {},
): unknown {
  const context: RuntimeContext = {
    program,
    maxCallDepth: options.maxCallDepth ?? DEFAULT_MAX_CALL_DEPTH,
    counters: options.counters,
    objects: options.objects ?? [],
    globals: options.globals ?? (globalThis as unknown as Record<string, unknown>),
    globalLexical: options.globalLexical ?? new Map<string, GlobalCell>(),
    slotKind: options.slotKind ?? 'general',
  };
  const entry = program.functions[entryFnId];
  if (entry?.isAsync === true) {
    return startAsync(context, entryFnId, args, [], undefined);
  }
  const outcome = drive(context, {
    frames: [makeFrame(context, entryFnId, args, -1)],
    capability: null,
  });
  if (outcome.kind === 'return') return outcome.value;
  throw new TypeError('the VM entry function suspended unexpectedly');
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
  ctorClass: VmClass | null = null,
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
  for (let i = 0; i < copied; i++) {
    slots[i] = fnArgs[i]!;
  }
  const installed = Math.min(cells.length, fn.capturedSlots.length);
  for (let i = 0; i < installed; i++) {
    slots[fn.capturedSlots[i]!] = cells[i];
  }
  return { fn, slots, pc: 0, retDst, thisVal, args: fnArgs, constructTarget, home, ctorClass, superCalled: false };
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
    ctorClass: VmClass | null = null,
  ): Frame => {
    if (frames.length >= context.maxCallDepth) {
      throw new RangeError('Maximum call stack size exceeded');
    }
    const frame = makeFrame(context, fnId, fnArgs, retDst, thisVal, cells, constructTarget, home, ctorClass);
    frames.push(frame);
    return frame;
  };

  let frame = frames[frames.length - 1]!;
  let code = frame.fn.code;
  let consts = frame.fn.consts;
  let slots = frame.slots;
  let thisVal = frame.thisVal;
  let pc = frame.pc;

  for (;;) {
    try {
    if (pendingThrow !== undefined) {
      const thrown = pendingThrow.value;
      pendingThrow = undefined;
      throw thrown;
    }
    for (;;) {
    const op = code[pc]! as Opcode;
    if (counters !== undefined) {
      counters[op] = (counters[op] ?? 0) + 1;
    }

    switch (op) {
      case Op.CONST: {
        slots[code[pc + 1]!] = consts[code[pc + 2]!] as number;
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
        code = frame.fn.code;
        consts = frame.fn.consts;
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
          code = frame.fn.code;
          consts = frame.fn.consts;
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
        // Spread call: the argument list was assembled at runtime, so `this`
        // comes from a slot instead of the call-site shape.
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
          code = frame.fn.code;
          consts = frame.fn.consts;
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
          code = frame.fn.code;
          consts = frame.fn.consts;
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
        const name = consts[code[pc + 4]!] as string;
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
          code = frame.fn.code;
          consts = frame.fn.consts;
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
        // A default constructor forwards the arguments up the chain.
        let target: VmClass | null = owner.parent;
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
        code = frame.fn.code;
        consts = frame.fn.consts;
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
        let target: VmClass | null = owner.parent;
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
        code = frame.fn.code;
        consts = frame.fn.consts;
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
        // The constructor's implicit return must now yield the replacement this.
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
        // `IteratorClose` on a normal completion requires an object result.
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
        const source = slots[code[pc + 2]!];
        if (source === null || source === undefined) {
          throw new TypeError(`Cannot destructure ${String(source)} as it is ${String(source)}.`);
        }
        // Array patterns already index the source; rest follows the same rule.
        const rawLength = (source as { length?: unknown }).length;
        const length = typeof rawLength === 'number' ? Math.max(0, Math.floor(rawLength)) : 0;
        const start = code[pc + 3]!;
        const out: unknown[] = [];
        for (let i = start; i < length; i++) out.push((source as Record<number, unknown>)[i]);
        slots[code[pc + 1]!] = out;
        pc += 4;
        break;
      }
      case Op.OBJECT_REST: {
        const source = slots[code[pc + 2]!];
        if (source === null || source === undefined) {
          throw new TypeError(`Cannot destructure ${String(source)} as it is ${String(source)}.`);
        }
        const excluded = new Set<PropertyKey>();
        for (const key of slots[code[pc + 3]!] as readonly unknown[]) {
          excluded.add(typeof key === 'symbol' ? key : String(key));
        }
        const out: Record<PropertyKey, unknown> = {};
        const boxed = Object(source) as Record<PropertyKey, unknown>;
        for (const key of Reflect.ownKeys(boxed)) {
          if (excluded.has(key)) continue;
          const descriptor = Object.getOwnPropertyDescriptor(boxed, key);
          if (descriptor?.enumerable === true) out[key] = boxed[key];
        }
        slots[code[pc + 1]!] = out;
        pc += 4;
        break;
      }
      case Op.NEW_REGEXP: {
        slots[code[pc + 1]!] = new RegExp(
          consts[code[pc + 2]!] as string,
          consts[code[pc + 3]!] as string,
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
          // A missing constructor forwards arguments to the nearest ancestor
          // constructor, like the implicit derived constructor.
          let owner: VmClass | null = ctor;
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
          code = frame.fn.code;
          consts = frame.fn.consts;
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
          let owner: VmClass | null = ctor;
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
          code = frame.fn.code;
          consts = frame.fn.consts;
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
      case Op.JMP_IF_FALSE: {
        // Numeric truthiness matches `if (cond)`: 0, -0 and NaN all take the jump.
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
          // `new` keeps the fresh instance unless the constructor returns an object.
          const objectLike = value !== null && (typeof value === 'object' || typeof value === 'function');
          if (!objectLike) value = frame.constructTarget;
        }
        frames.pop();
        const caller = frames[frames.length - 1];
        if (caller === undefined) {
          if (execution.capability !== null) {
            execution.capability.resolve(value);
            return { kind: 'settled' };
          }
          return { kind: 'return', value };
        }
        caller.slots[frame.retDst] = value;
        frame = caller;
        code = caller.fn.code;
        consts = caller.fn.consts;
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
        return {
          kind: 'suspend',
          record: {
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
        const source = code[pc + 2]!;
        const value = slots[source];
        if (value === TDZ) {
          throw new ReferenceError('Cannot access a binding before initialization');
        }
        slots[code[pc + 1]!] =
          isVmClass(value) ? 'function' : typeof value;
        pc += 3;
        break;
      }
      case Op.LOAD_GLOBAL: {
        const name = consts[code[pc + 2]!] as string;
        const cell = globalLexical.get(name);
        if (cell !== undefined) {
          if (cell.value === TDZ) {
            throw new ReferenceError(`Cannot access '${name}' before initialization`);
          }
          slots[code[pc + 1]!] = cell.value;
        } else if (!(name in globals)) {
          throw new ReferenceError(`${name} is not defined`);
        } else {
          slots[code[pc + 1]!] = globals[name];
        }
        pc += 3;
        break;
      }
      case Op.STORE_GLOBAL: {
        const name = consts[code[pc + 1]!] as string;
        const value = slots[code[pc + 2]!];
        const strict = code[pc + 3]! !== 0;
        const cell = globalLexical.get(name);
        if (cell !== undefined) {
          if (cell.const) throw new TypeError('Assignment to constant variable.');
          if (cell.value === TDZ) {
            throw new ReferenceError(`Cannot access '${name}' before initialization`);
          }
          cell.value = value;
        } else if (!(name in globals)) {
          if (strict) throw new ReferenceError(`${name} is not defined`);
          Reflect.defineProperty(globals, name, {
            value,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        } else if (!Reflect.set(globals, name, value) && strict) {
          throw new TypeError(`Cannot assign to read only property '${name}'`);
        }
        pc += 4;
        break;
      }
      case Op.TYPEOF_GLOBAL: {
        const name = consts[code[pc + 2]!] as string;
        const cell = globalLexical.get(name);
        if (cell !== undefined) {
          if (cell.value === TDZ) {
            throw new ReferenceError(`Cannot access '${name}' before initialization`);
          }
          slots[code[pc + 1]!] = typeof cell.value;
        } else if (!(name in globals)) {
          slots[code[pc + 1]!] = 'undefined';
        } else {
          slots[code[pc + 1]!] = typeof globals[name];
        }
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
        const blockId = blockIdAt(frame.fn, pc);
        const handler = blockId === undefined ? undefined : handlerAt(frame.fn, blockId);
        if (handler !== undefined) {
          if (handler.catchSlot !== null) slots[handler.catchSlot] = thrown;
          pc = handler.catchOffset;
          break;
        }
        frames.pop();
        const caller = frames[frames.length - 1];
        if (caller === undefined) {
          if (execution.capability !== null) {
            execution.capability.reject(thrown);
            return { kind: 'settled' };
          }
          throw thrown;
        }
        frame = caller;
        code = caller.fn.code;
        consts = caller.fn.consts;
        slots = caller.slots;
        thisVal = caller.thisVal;
        pc = caller.pc > 0 ? caller.pc - 1 : 0;
      }
      continue;
    }
  }
}

function scheduleResume(context: RuntimeContext, record: SuspendRecord): void {
  Promise.resolve(record.promise).then(
    (value) => {
      resumeAsync(context, record, true, value);
    },
    (reason: unknown) => {
      resumeAsync(context, record, false, reason);
    },
  );
}

function resumeAsync(
  context: RuntimeContext,
  record: SuspendRecord,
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
  const execution: Execution = { frames: record.frames, capability: record.capability };
  try {
    const outcome = fulfilled
      ? drive(context, execution)
      : drive(context, execution, { value });
    if (outcome.kind === 'suspend') scheduleResume(context, outcome.record);
  } catch (error) {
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
  try {
    const frame = makeFrame(context, fnId, fnArgs, -1, thisVal, cells, undefined, home);
    const outcome = drive(context, { frames: [frame], capability });
    if (outcome.kind === 'suspend') scheduleResume(context, outcome.record);
  } catch (error) {
    capability.reject(error);
  }
  return promise;
}

/** Finds the block containing `pc`, or undefined when the pc is out of range. */
function blockIdAt(fn: VmFunction, pc: number): number | undefined {
  const blocks = fn.blocks;
  if (blocks === undefined || blocks.length === 0) return undefined;
  let low = 0;
  let high = blocks.length - 1;
  let found: number | undefined;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const entry = blocks[mid]!;
    if (entry.offset <= pc) {
      found = entry.id;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

/** Innermost catch handler covering `blockId`, or undefined. */
function handlerAt(fn: VmFunction, blockId: number): VmHandler | undefined {
  const handlers = fn.handlers;
  if (handlers === undefined) return undefined;
  let best: VmHandler | undefined;
  let bestSpan = Infinity;
  for (const handler of handlers) {
    if (blockId < handler.tryStart || blockId > handler.tryEnd) continue;
    const span = handler.tryEnd - handler.tryStart;
    if (best === undefined || span < bestSpan) {
      best = handler;
      bestSpan = span;
    }
  }
  return best;
}

function assertNever(value: never): never {
  throw new RangeError(`Unhandled opcode: ${String(value)}`);
}

// Host-delegated operators. The casts are type-level only: the runtime values are
// whatever a slot holds, which is exactly what the JS operator must see.
const addAny = (a: unknown, b: unknown): unknown => (a as number) + (b as number);
const subtractAny = (a: unknown, b: unknown): unknown => (a as number) - (b as number);
const multiplyAny = (a: unknown, b: unknown): unknown => (a as number) * (b as number);
const divideAny = (a: unknown, b: unknown): unknown => (a as number) / (b as number);
const moduloAny = (a: unknown, b: unknown): unknown => (a as number) % (b as number);
const powerAny = (a: unknown, b: unknown): unknown => (a as number) ** (b as number);
const looseEquals = (a: unknown, b: unknown): boolean => (a as number) == (b as number);
const strictNotEquals = (a: unknown, b: unknown): boolean => (a as number) !== (b as number);

/** `ToPrimitive(value, hint number)`: @@toPrimitive, then valueOf, then toString. */
function toPrimitiveNumber(value: unknown): unknown {
  if (value === null) return value;
  const type = typeof value;
  if (type !== 'object' && type !== 'function') return value;
  const exotic = (value as Record<symbol, unknown>)[Symbol.toPrimitive];
  if (typeof exotic === 'function') {
    const result = (exotic as (hint: string) => unknown).call(value, 'number');
    if (result === null || (typeof result !== 'object' && typeof result !== 'function')) {
      return result;
    }
    throw new TypeError('Cannot convert object to primitive value');
  }
  for (const name of ['valueOf', 'toString'] as const) {
    const method = (value as Record<string, unknown>)[name];
    if (typeof method === 'function') {
      const result = (method as () => unknown).call(value);
      if (result === null || (typeof result !== 'object' && typeof result !== 'function')) {
        return result;
      }
    }
  }
  throw new TypeError('Cannot convert object to primitive value');
}

/**
 * `ToNumeric`: `ToPrimitive(hint number)` then Number or BigInt. Not `Number()`:
 * an object whose `valueOf` returns a BigInt must stay BigInt.
 */
function toNumeric(value: unknown): number | bigint {
  const primitive = toPrimitiveNumber(value);
  return typeof primitive === 'bigint' ? primitive : Number(primitive);
}

function stepNumeric(value: unknown, delta: 1 | -1): number | bigint {
  const numeric = toNumeric(value);
  return typeof numeric === 'bigint' ? numeric + BigInt(delta) : numeric + delta;
}

/** One non-number anywhere makes the whole slot array PACKED_ELEMENTS. */
function makeMixedSlotFile(count: number): number[] {
  const slots = new Array<number>(count).fill(0);
  if (count > 0) {
    (slots as unknown[])[count - 1] = undefined;
  }
  return slots;
}

export function totalInstructions(counters: Uint32Array): number {
  let total = 0;
  for (const count of counters) {
    total += count;
  }
  return total;
}
