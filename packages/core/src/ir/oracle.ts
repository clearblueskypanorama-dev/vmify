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
} from '../runtime/coerce.js';
import {
  TDZ,
  type Cell,
  type GlobalCell,
  type VmClosure,
} from '../runtime/types.js';
import {
  VmClass,
  collectObjectRest,
  copyDataProperties,
  createArgumentsObject,
  isVmClass,
  loadGlobalValue,
  sliceArrayRest,
  storeGlobalValue,
  superBaseOf,
  typeofGlobalValue,
} from '../runtime/values.js';
import type { ConstantValue, FunctionIR, IrOp, ModuleIR } from './types.js';

/**
 * Canonical `ModuleIR` oracle (`V2-1`).
 *
 * This interpreter deliberately has no physical bytecode, sealing, chaos,
 * fiber or per-call layers: it exists to execute lowered IR directly and act as
 * the semantic baseline for the v2 frontend and graph passes. It is not the
 * production runtime.
 */

export interface OracleOptions {
  readonly globals?: Record<string, unknown>;
  readonly globalLexical?: Map<string, GlobalCell>;
  readonly maxCallDepth?: number;
}

export class OracleUnsupportedError extends RangeError {}

interface ClosureMeta {
  readonly fnId: number;
  readonly cells: readonly Cell[];
  readonly thisVal: unknown;
  home: unknown;
  readonly ctx: OracleContext;
}

interface Frame {
  readonly fnId: number;
  readonly fn: FunctionIR;
  readonly slots: unknown[];
  readonly args: readonly unknown[];
  thisVal: unknown;
  readonly home: unknown;
  readonly ctorClass: VmClass | null;
  constructTarget: unknown;
  superCalled: boolean;
  argsObject?: Record<PropertyKey, unknown>;
}

interface OracleContext {
  readonly module: ModuleIR;
  readonly globals: Record<string, unknown>;
  readonly globalLexical: Map<string, GlobalCell>;
  readonly maxCallDepth: number;
  readonly constants: { done: boolean; value: unknown }[];
  depth: number;
}

const CLOSURES = new WeakMap<Function, ClosureMeta>();

function closureMetaOf(value: unknown): ClosureMeta | undefined {
  return typeof value === 'function' ? CLOSURES.get(value) : undefined;
}

function constantToValue(constant: ConstantValue | undefined, index: number): unknown {
  if (constant === undefined) throw new RangeError(`constant index ${String(index)} out of range`);
  switch (constant.kind) {
    case 'null':
      return null;
    case 'undefined':
      return undefined;
    case 'boolean':
      return constant.value;
    case 'number':
      return constant.value;
    case 'bigint':
      return BigInt(constant.value);
    case 'string':
      return constant.value;
    case 'regexp':
      return new RegExp(constant.pattern, constant.flags);
  }
}

function readConstant(ctx: OracleContext, index: number): unknown {
  const constant = ctx.module.constants[index];
  // A regexp literal creates a fresh instance on every evaluation, so its
  // `lastIndex` must not be shared through the constant cache.
  if (constant?.kind === 'regexp') return constantToValue(constant, index);
  const cached = ctx.constants[index];
  if (cached?.done === true) return cached.value;
  const value = constantToValue(constant, index);
  ctx.constants[index] = { done: true, value };
  return value;
}

function stringConstant(ctx: OracleContext, index: number): string {
  return readConstant(ctx, index) as string;
}

function makeFrame(
  ctx: OracleContext,
  fnId: number,
  args: readonly unknown[],
  thisVal: unknown,
  cells: readonly Cell[],
  ctorClass: VmClass | null,
  home: unknown,
  constructTarget: unknown = undefined,
): Frame {
  const fn = ctx.module.functions[fnId];
  if (fn === undefined) throw new RangeError(`Unknown function id ${String(fnId)}`);
  const slots = new Array<unknown>(fn.localCount).fill(undefined);
  for (let index = 0; index < fn.paramCount; index++) slots[index] = args[index];
  const captured = Math.min(cells.length, fn.capturedCells.length);
  for (let index = 0; index < captured; index++) {
    slots[fn.capturedCells[index]!] = cells[index];
  }
  return {
    fnId,
    fn,
    slots,
    args,
    thisVal,
    home,
    ctorClass,
    constructTarget,
    superCalled: false,
  };
}

function createClosure(
  ctx: OracleContext,
  meta: Omit<ClosureMeta, 'ctx'>,
): Function {
  const stored: ClosureMeta = { ...meta, ctx };
  const closure = Object.assign(function (this: unknown, ...args: unknown[]): unknown {
    if (new.target !== undefined) {
      throw new TypeError('constructing virtualized functions is not supported yet');
    }
    return invokeClosure(stored, args, this);
  });
  CLOSURES.set(closure, stored);
  return closure;
}

function invokeClosure(
  meta: ClosureMeta,
  args: readonly unknown[],
  thisArg: unknown,
): unknown {
  const ctx = meta.ctx;
  const fn = ctx.module.functions[meta.fnId];
  if (fn === undefined) throw new RangeError(`Unknown function id ${String(meta.fnId)}`);
  const callThis = fn.isArrow === true ? meta.thisVal : thisArg;
  if (fn.isAsync === true) {
    return startAsync(ctx, meta.fnId, args, callThis, meta.cells, null, meta.home);
  }
  return runSync(ctx, meta.fnId, args, callThis, meta.cells, null, meta.home);
}


function runSync(
  ctx: OracleContext,
  fnId: number,
  args: readonly unknown[],
  thisVal: unknown,
  cells: readonly Cell[] = [],
  ctorClass: VmClass | null = null,
  home: unknown = undefined,
  constructTarget: unknown = undefined,
): unknown {
  const frame = makeFrame(ctx, fnId, args, thisVal, cells, ctorClass, home, constructTarget);
  const generator = execFrame(ctx, frame);
  const next = generator.next();
  if (next.done !== true) {
    throw new TypeError('a synchronous IR function suspended unexpectedly');
  }
  return next.value;
}

function startAsync(
  ctx: OracleContext,
  fnId: number,
  args: readonly unknown[],
  thisVal: unknown,
  cells: readonly Cell[] = [],
  ctorClass: VmClass | null = null,
  home: unknown = undefined,
): Promise<unknown> {
  const frame = makeFrame(ctx, fnId, args, thisVal, cells, ctorClass, home);
  const generator = execFrame(ctx, frame);
  return new Promise((resolve, reject) => {
    const step = (input?: { readonly ok: boolean; readonly value?: unknown; readonly error?: unknown }): void => {
      let next: IteratorResult<unknown, unknown>;
      try {
        next =
          input === undefined
            ? generator.next()
            : input.ok
              ? generator.next(input.value)
              : generator.throw(input.error);
      } catch (error) {
        reject(error);
        return;
      }
      if (next.done === true) {
        resolve(next.value);
        return;
      }
      Promise.resolve(next.value).then(
        (value) => step({ ok: true, value }),
        (error) => step({ ok: false, error }),
      );
    };
    step();
  });
}

function findHandler(
  fn: FunctionIR,
  blockId: number,
): { catchBlock: number; catchSlot: number | null } | undefined {
  let best: { catchBlock: number; catchSlot: number | null; span: number } | undefined;
  for (const entry of fn.exceptions) {
    if (blockId < entry.tryStartBlock || blockId > entry.tryEndBlock) continue;
    if (entry.finallyBlock !== null) {
      throw new OracleUnsupportedError('oracle: try/finally is not supported');
    }
    if (entry.catchBlock === null) continue;
    const span = entry.tryEndBlock - entry.tryStartBlock;
    if (best === undefined || span < best.span) {
      best = { catchBlock: entry.catchBlock, catchSlot: entry.catchSlot, span };
    }
  }
  return best === undefined ? undefined : { catchBlock: best.catchBlock, catchSlot: best.catchSlot };
}

function* execFrame(
  ctx: OracleContext,
  frame: Frame,
): Generator<unknown, unknown, unknown> {
  if (ctx.depth >= ctx.maxCallDepth) {
    throw new RangeError('Maximum call stack size exceeded');
  }
  ctx.depth++;
  try {
    let blockId = 0;
    let opIndex = 0;
    outer: for (;;) {
      const block = frame.fn.blocks[blockId];
      if (block === undefined) throw new RangeError(`missing block ${String(blockId)}`);
      try {
        while (opIndex < block.ops.length) {
          execOp(ctx, frame, block.ops[opIndex]!);
          opIndex++;
        }
        const term = block.terminator;
        switch (term.op) {
          case 'JMP':
            blockId = term.targetBlock;
            opIndex = 0;
            continue outer;
          case 'JMP_IF_FALSE':
            blockId = frame.slots[term.condSlot] ? term.thenBlock : term.elseBlock;
            opIndex = 0;
            continue outer;
          case 'MESH_JUMP':
            throw new OracleUnsupportedError('oracle: mesh jumps need a graph execution plan');
          case 'RET': {
            let value = frame.slots[term.valSlot];
            if (frame.constructTarget !== undefined) {
              const objectLike =
                value !== null && (typeof value === 'object' || typeof value === 'function');
              if (!objectLike) value = frame.constructTarget;
            }
            return value;
          }
          case 'THROW':
            throw frame.slots[term.errSlot];
          case 'AWAIT': {
            const resolved = yield frame.slots[term.promiseSlot];
            frame.slots[term.dstSlot] = resolved;
            blockId = term.resumeBlock;
            opIndex = 0;
            continue outer;
          }
          case 'END_FINALLY':
            throw new OracleUnsupportedError('oracle: END_FINALLY is not supported');
        }
      } catch (error) {
        const handler = findHandler(frame.fn, blockId);
        if (handler === undefined) throw error;
        if (handler.catchSlot !== null) frame.slots[handler.catchSlot] = error;
        blockId = handler.catchBlock;
        opIndex = 0;
        continue outer;
      }
    }
  } finally {
    ctx.depth--;
  }
}

function asPropertyKey(value: unknown): PropertyKey {
  return value as PropertyKey;
}

function callValue(
  ctx: OracleContext,
  callee: unknown,
  thisArg: unknown,
  args: readonly unknown[],
): unknown {
  const meta = closureMetaOf(callee);
  if (meta !== undefined) {
    const fn = ctx.module.functions[meta.fnId];
    if (fn === undefined) throw new RangeError(`Unknown function id ${String(meta.fnId)}`);
    const callThis = fn.isArrow === true ? meta.thisVal : thisArg;
    if (fn.isAsync === true) {
      return startAsync(ctx, meta.fnId, args, callThis, meta.cells, null, meta.home);
    }
    return runSync(ctx, meta.fnId, args, callThis, meta.cells, null, meta.home);
  }
  if (typeof callee !== 'function') {
    throw new TypeError(`${String(callee)} is not a function`);
  }
  return Reflect.apply(callee, thisArg, args);
}

function constructValue(ctx: OracleContext, ctor: unknown, args: readonly unknown[]): unknown {
  if (closureMetaOf(ctor) !== undefined) {
    throw new TypeError('constructing virtualized functions is not supported yet');
  }
  if (isVmClass(ctor)) return constructClass(ctx, ctor, args);
  if (typeof ctor !== 'function') {
    throw new TypeError(`${String(ctor)} is not a constructor`);
  }
  return Reflect.construct(ctor, args);
}

function constructClass(ctx: OracleContext, klass: VmClass, args: readonly unknown[]): unknown {
  const instance = Object.create(klass.prototype) as object;
  let owner: VmClass | null = klass;
  while (owner !== null && owner.ctor === null) owner = owner.parent;
  if (owner === null || owner.ctor === null) return instance;
  const meta = closureMetaOf(owner.ctor);
  if (meta === undefined) throw new TypeError('class constructor is not a virtualized function');
  return runSync(ctx, meta.fnId, args, instance, meta.cells, owner, meta.home, instance);
}

function superConstructor(target: VmClass): ClosureMeta {
  const meta = closureMetaOf(target.ctor);
  if (meta === undefined) throw new TypeError('class constructor is not a virtualized function');
  return meta;
}

function execOp(ctx: OracleContext, frame: Frame, op: IrOp): void {
  const slots = frame.slots;
  switch (op.op) {
    case 'CONST':
      slots[op.dst] = readConstant(ctx, op.constIdx);
      return;
    case 'MOV':
      slots[op.dst] = slots[op.src];
      return;
    case 'LOAD_UNINIT':
      slots[op.dst] = TDZ;
      return;
    case 'CHECK_TDZ':
      if (slots[op.src] === TDZ) {
        throw new ReferenceError('Cannot access a binding before initialization');
      }
      return;
    case 'LOAD_GLOBAL':
      slots[op.dst] = loadGlobalValue(ctx.globals, ctx.globalLexical, stringConstant(ctx, op.nameConstIdx));
      return;
    case 'TYPEOF_GLOBAL':
      slots[op.dst] = typeofGlobalValue(ctx.globals, ctx.globalLexical, stringConstant(ctx, op.nameConstIdx));
      return;
    case 'STORE_GLOBAL':
      storeGlobalValue(
        ctx.globals,
        ctx.globalLexical,
        stringConstant(ctx, op.nameConstIdx),
        slots[op.src],
        frame.fn.strict,
      );
      return;
    case 'CELL_NEW':
      slots[op.dst] = { value: slots[op.initSrc] } satisfies Cell;
      return;
    case 'CELL_GET': {
      const cell = slots[op.cellSlot] as Cell;
      if (cell.value === TDZ) {
        throw new ReferenceError('Cannot access a binding before initialization');
      }
      slots[op.dst] = cell.value;
      return;
    }
    case 'CELL_SET':
      (slots[op.cellSlot] as Cell).value = slots[op.src];
      return;
    case 'ADD_ANY':
      slots[op.dst] = addAny(slots[op.a], slots[op.b]);
      return;
    case 'ADD_I32':
      slots[op.dst] = ((slots[op.a] as number) + (slots[op.b] as number)) | 0;
      return;
    case 'SUB_I32':
      slots[op.dst] = ((slots[op.a] as number) - (slots[op.b] as number)) | 0;
      return;
    case 'MUL_I32':
      slots[op.dst] = ((slots[op.a] as number) * (slots[op.b] as number)) | 0;
      return;
    case 'SUB_ANY':
      slots[op.dst] = subtractAny(slots[op.a], slots[op.b]);
      return;
    case 'MUL_ANY':
      slots[op.dst] = multiplyAny(slots[op.a], slots[op.b]);
      return;
    case 'DIV_ANY':
      slots[op.dst] = divideAny(slots[op.a], slots[op.b]);
      return;
    case 'MOD_ANY':
      slots[op.dst] = moduloAny(slots[op.a], slots[op.b]);
      return;
    case 'POW_ANY':
      slots[op.dst] = powerAny(slots[op.a], slots[op.b]);
      return;
    case 'BIT_AND':
      slots[op.dst] = (slots[op.a] as number) & (slots[op.b] as number);
      return;
    case 'BIT_OR':
      slots[op.dst] = (slots[op.a] as number) | (slots[op.b] as number);
      return;
    case 'BIT_XOR':
      slots[op.dst] = (slots[op.a] as number) ^ (slots[op.b] as number);
      return;
    case 'SHL':
      slots[op.dst] = (slots[op.a] as number) << (slots[op.b] as number);
      return;
    case 'SHR':
      slots[op.dst] = (slots[op.a] as number) >> (slots[op.b] as number);
      return;
    case 'USHR':
      slots[op.dst] = (slots[op.a] as number) >>> (slots[op.b] as number);
      return;
    case 'EQ':
      slots[op.dst] = looseEquals(slots[op.a], slots[op.b]);
      return;
    case 'NEQ':
      slots[op.dst] = !looseEquals(slots[op.a], slots[op.b]);
      return;
    case 'SEQ':
      slots[op.dst] = slots[op.a] === slots[op.b];
      return;
    case 'SNEQ':
      slots[op.dst] = strictNotEquals(slots[op.a], slots[op.b]);
      return;
    case 'LT':
      slots[op.dst] = (slots[op.a] as number) < (slots[op.b] as number);
      return;
    case 'LTE':
      slots[op.dst] = (slots[op.a] as number) <= (slots[op.b] as number);
      return;
    case 'GT':
      slots[op.dst] = (slots[op.a] as number) > (slots[op.b] as number);
      return;
    case 'GTE':
      slots[op.dst] = (slots[op.a] as number) >= (slots[op.b] as number);
      return;
    case 'IN': {
      slots[op.dst] = Reflect.has(slots[op.obj] as object, asPropertyKey(slots[op.key]));
      return;
    }
    case 'INSTANCEOF': {
      const rhs = slots[op.rhs];
      if (typeof rhs !== 'function') throw new TypeError('Right-hand side of instanceof is not callable');
      slots[op.dst] = (slots[op.lhs] as object) instanceof rhs;
      return;
    }
    case 'NEG':
      slots[op.dst] = -(slots[op.src] as number);
      return;
    case 'POS':
      slots[op.dst] = +(slots[op.src] as number);
      return;
    case 'NOT':
      slots[op.dst] = !slots[op.src];
      return;
    case 'BIT_NOT':
      slots[op.dst] = ~(slots[op.src] as number);
      return;
    case 'TYPEOF': {
      const value = slots[op.src];
      if (value === TDZ) throw new ReferenceError('Cannot access a binding before initialization');
      slots[op.dst] = isVmClass(value) ? 'function' : typeof value;
      return;
    }
    case 'VOID':
      slots[op.dst] = undefined;
      return;
    case 'INC': {
      slots[op.target] = stepNumeric(slots[op.target], 1);
      return;
    }
    case 'DEC': {
      slots[op.target] = stepNumeric(slots[op.target], -1);
      return;
    }
    case 'POST_INC': {
      const old = toNumeric(slots[op.target]);
      const next = typeof old === 'bigint' ? old + 1n : old + 1;
      if (op.dst !== op.target) slots[op.dst] = old;
      slots[op.target] = next;
      return;
    }
    case 'POST_DEC': {
      const old = toNumeric(slots[op.target]);
      const next = typeof old === 'bigint' ? old - 1n : old - 1;
      if (op.dst !== op.target) slots[op.dst] = old;
      slots[op.target] = next;
      return;
    }
    case 'OBJ_NEW':
      slots[op.dst] = {};
      return;
    case 'ARR_NEW': {
      const array: unknown[] = [];
      for (let index = 0; index < op.count; index++) array.push(slots[op.startSlot + index]);
      slots[op.dst] = array;
      return;
    }
    case 'ARR_PUSH':
      (slots[op.array] as unknown[]).push(slots[op.src]);
      return;
    case 'OBJ_SPREAD':
      copyDataProperties(slots[op.obj] as Record<PropertyKey, unknown>, slots[op.src]);
      return;
    case 'GET_PROP': {
      const target = slots[op.obj];
      const key = asPropertyKey(slots[op.key]);
      if (target === null || target === undefined) {
        throw new TypeError(`Cannot read properties of ${String(target)} (reading '${String(key)}')`);
      }
      slots[op.dst] = (target as Record<PropertyKey, unknown>)[key];
      return;
    }
    case 'SET_PROP': {
      const target = slots[op.obj];
      const key = asPropertyKey(slots[op.key]);
      if (!Reflect.set(target as object, key, slots[op.val]) && frame.fn.strict) {
        throw new TypeError(`Cannot assign to read only property '${String(key)}'`);
      }
      return;
    }
    case 'DEL_PROP': {
      const target = slots[op.obj];
      const key = asPropertyKey(slots[op.key]);
      if (target === null || target === undefined) {
        throw new TypeError('Cannot convert undefined or null to object');
      }
      const deleted = Reflect.deleteProperty(Object(target) as object, key);
      if (!deleted && frame.fn.strict) throw new TypeError(`Cannot delete property '${String(key)}'`);
      slots[op.dst] = deleted;
      return;
    }
    case 'GET_KEYS':
      slots[op.dst] = Object.keys(Object(slots[op.obj]) as object);
      return;
    case 'GET_THIS':
      slots[op.dst] = frame.thisVal;
      return;
    case 'GET_ARGS':
      frame.argsObject ??= createArgumentsObject(frame.args);
      slots[op.dst] = frame.argsObject;
      return;
    case 'REQUIRE_OBJECT': {
      const value = slots[op.src];
      if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        throw new TypeError(`Iterator result ${String(value)} is not an object`);
      }
      return;
    }
    case 'MAKE_FUNCTION':
      slots[op.dst] = createClosure(ctx, {
        fnId: op.fnId,
        cells: [],
        thisVal: frame.thisVal,
        home: frame.home,
      });
      return;
    case 'MAKE_CLOSURE': {
      const cells: Cell[] = [];
      for (let index = 0; index < op.cellCount; index++) cells.push(slots[op.cellStartSlot + index] as Cell);
      slots[op.dst] = createClosure(ctx, {
        fnId: op.fnId,
        cells,
        thisVal: frame.thisVal,
        home: frame.home,
      });
      return;
    }
    case 'CALL': {
      const args: unknown[] = [];
      for (let index = 0; index < op.argCount; index++) args.push(slots[op.argStartSlot + index]);
      slots[op.dst] = callValue(ctx, slots[op.callee], undefined, args);
      return;
    }
    case 'CALL_DIRECT': {
      const args: unknown[] = [];
      for (let index = 0; index < op.argCount; index++) args.push(slots[op.argStartSlot + index]);
      const fn = ctx.module.functions[op.fnId];
      if (fn === undefined) throw new RangeError(`Unknown function id ${String(op.fnId)}`);
      slots[op.dst] =
        fn.isAsync === true
          ? startAsync(ctx, op.fnId, args, undefined)
          : runSync(ctx, op.fnId, args, undefined);
      return;
    }
    case 'CALL_METHOD': {
      const receiver = slots[op.obj];
      const key = asPropertyKey(slots[op.key]);
      if (receiver === null || receiver === undefined) {
        throw new TypeError(`Cannot read properties of ${String(receiver)} (reading '${String(key)}')`);
      }
      const method = (receiver as Record<PropertyKey, unknown>)[key];
      const args: unknown[] = [];
      for (let index = 0; index < op.argCount; index++) args.push(slots[op.argStartSlot + index]);
      slots[op.dst] = callValue(ctx, method, receiver, args);
      return;
    }
    case 'NEW': {
      const args: unknown[] = [];
      for (let index = 0; index < op.argCount; index++) args.push(slots[op.argStartSlot + index]);
      slots[op.dst] = constructValue(ctx, slots[op.ctor], args);
      return;
    }
    case 'CALL_ARGS':
      slots[op.dst] = callValue(
        ctx,
        slots[op.callee],
        slots[op.thisVal],
        slots[op.args] as readonly unknown[],
      );
      return;
    case 'NEW_ARGS':
      slots[op.dst] = constructValue(ctx, slots[op.ctor], slots[op.args] as readonly unknown[]);
      return;
    case 'SUPER_CALL_ARGS': {
      const owner = frame.ctorClass;
      if (owner === null) throw new TypeError('super() is only valid in a derived constructor');
      if (frame.superCalled) throw new ReferenceError('Super constructor may only be called once');
      frame.superCalled = true;
      if (owner.parent === null) throw new TypeError('super() is only valid in a derived constructor');
      let target: VmClass | null = owner.parent;
      while (target !== null && target.ctor === null) target = target.parent;
      if (target === null || target.ctor === null) {
        slots[op.dst] = frame.thisVal;
        return;
      }
      const meta = superConstructor(target);
      slots[op.dst] = runSync(
        ctx,
        meta.fnId,
        slots[op.args] as readonly unknown[],
        frame.thisVal,
        meta.cells,
        target,
        meta.home,
        frame.thisVal,
      );
      return;
    }
    case 'NEW_TARGET':
      slots[op.dst] = frame.constructTarget;
      return;
    case 'MAKE_CLASS': {
      const parent = slots[op.parent];
      if (parent !== null && !isVmClass(parent)) {
        throw new TypeError(`Class extends value ${String(parent)} is not a constructor or null`);
      }
      slots[op.dst] = new VmClass(
        slots[op.ctor] as VmClosure | null,
        stringConstant(ctx, op.nameConstIdx),
        parent as VmClass | null,
      );
      return;
    }
    case 'GET_SUPER': {
      const base = superBaseOf(frame.home);
      slots[op.dst] = Reflect.get(base as object, asPropertyKey(slots[op.key]), frame.thisVal);
      return;
    }
    case 'CALL_SUPER': {
      const base = superBaseOf(frame.home);
      const key = asPropertyKey(slots[op.key]);
      const method = Reflect.get(base as object, key, frame.thisVal);
      const args: unknown[] = [];
      for (let index = 0; index < op.argCount; index++) args.push(slots[op.argStartSlot + index]);
      slots[op.dst] = callValue(ctx, method, frame.thisVal, args);
      return;
    }
    case 'SUPER_CALL': {
      const owner = frame.ctorClass;
      if (owner === null) throw new TypeError('super() is only valid in a derived constructor');
      if (frame.superCalled) throw new ReferenceError('Super constructor may only be called once');
      frame.superCalled = true;
      if (owner.parent === null) throw new TypeError('super() is only valid in a derived constructor');
      let target: VmClass | null = owner.parent;
      while (target !== null && target.ctor === null) target = target.parent;
      if (target === null || target.ctor === null) {
        slots[op.dst] = frame.thisVal;
        return;
      }
      const args: unknown[] = [];
      for (let index = 0; index < op.argCount; index++) args.push(slots[op.argStartSlot + index]);
      const meta = superConstructor(target);
      slots[op.dst] = runSync(
        ctx,
        meta.fnId,
        args,
        frame.thisVal,
        meta.cells,
        target,
        meta.home,
        frame.thisVal,
      );
      return;
    }
    case 'SET_THIS': {
      const value = slots[op.src];
      if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        throw new TypeError('Super constructor must return an object');
      }
      frame.thisVal = value;
      if (frame.constructTarget !== undefined) frame.constructTarget = value;
      return;
    }
    case 'SET_HOME': {
      const meta = closureMetaOf(slots[op.closure]);
      if (meta !== undefined) meta.home = slots[op.home];
      return;
    }
    case 'REST_ARGS':
      slots[op.dst] = frame.args.slice(op.start);
      return;
    case 'ARRAY_REST':
      slots[op.dst] = sliceArrayRest(slots[op.src], op.start);
      return;
    case 'OBJECT_REST':
      slots[op.dst] = collectObjectRest(slots[op.src], slots[op.exclusions] as readonly unknown[]);
      return;
    default: {
      const unhandled: never = op;
      throw new OracleUnsupportedError(`oracle: unsupported IR op ${JSON.stringify(unhandled)}`);
    }
  }
}

export function runOracle(
  module: ModuleIR,
  entryFnId = 0,
  args: readonly unknown[] = [],
  options: OracleOptions = {},
): unknown {
  const ctx: OracleContext = {
    module,
    globals: options.globals ?? (globalThis as unknown as Record<string, unknown>),
    globalLexical: options.globalLexical ?? new Map<string, GlobalCell>(),
    maxCallDepth: options.maxCallDepth ?? 1024,
    constants: [],
    depth: 0,
  };
  const entry = module.functions[entryFnId];
  if (entry === undefined) throw new RangeError(`Unknown function id ${String(entryFnId)}`);
  if (entry.isAsync === true) {
    return startAsync(ctx, entryFnId, args, undefined);
  }
  return runSync(ctx, entryFnId, args, undefined);
}
