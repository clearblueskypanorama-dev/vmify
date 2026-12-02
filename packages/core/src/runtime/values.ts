import {
  TDZ,
  type GlobalCell,
  type VmClassInstance,
  type VmClosure,
} from './types.js';

const VM_CLASSES = new WeakSet<object>();

/**
 * A class value: the optional VM constructor closure plus the prototype that
 * `new` instances inherit from. `prototype` and `name` are real properties so
 * `GET_PROP`/`SET_PROP` reach them without extra opcodes.
 *
 * The value's own [[Prototype]] is rewired for static inheritance, so
 * `instanceof VmClass` no longer identifies one. A module-local WeakSet is the
 * brand instead.
 */
export class VmClass implements VmClassInstance {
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

export function isVmClass(value: unknown): value is VmClass {
  return typeof value === 'object' && value !== null && VM_CLASSES.has(value);
}

/** `super` looks up on the home object's prototype; a root class uses Function.prototype. */
export function superBaseOf(home: unknown): object | null {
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
export function createArgumentsObject(args: readonly unknown[]): Record<PropertyKey, unknown> {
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
export function copyDataProperties(target: Record<PropertyKey, unknown>, source: unknown): void {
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

export function sliceArrayRest(source: unknown, start: number): unknown[] {
  if (source === null || source === undefined) {
    throw new TypeError(`Cannot destructure ${String(source)} as it is ${String(source)}.`);
  }
  // Array patterns already index the source; rest follows the same rule.
  const rawLength = (source as { length?: unknown }).length;
  const length = typeof rawLength === 'number' ? Math.max(0, Math.floor(rawLength)) : 0;
  const out: unknown[] = [];
  for (let i = start; i < length; i++) out.push((source as Record<number, unknown>)[i]);
  return out;
}

export function collectObjectRest(
  source: unknown,
  excludedKeys: readonly unknown[],
): Record<PropertyKey, unknown> {
  if (source === null || source === undefined) {
    throw new TypeError(`Cannot destructure ${String(source)} as it is ${String(source)}.`);
  }
  const excluded = new Set<PropertyKey>();
  for (const key of excludedKeys) {
    excluded.add(typeof key === 'symbol' ? key : String(key));
  }
  const out: Record<PropertyKey, unknown> = {};
  const boxed = Object(source) as Record<PropertyKey, unknown>;
  for (const key of Reflect.ownKeys(boxed)) {
    if (excluded.has(key)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(boxed, key);
    if (descriptor?.enumerable === true) out[key] = boxed[key];
  }
  return out;
}

export function loadGlobalValue(
  globals: Record<string, unknown>,
  globalLexical: Map<string, GlobalCell>,
  name: string,
): unknown {
  const cell = globalLexical.get(name);
  if (cell !== undefined) {
    if (cell.value === TDZ) {
      throw new ReferenceError(`Cannot access '${name}' before initialization`);
    }
    return cell.value;
  }
  if (!(name in globals)) {
    throw new ReferenceError(`${name} is not defined`);
  }
  return globals[name];
}

export function storeGlobalValue(
  globals: Record<string, unknown>,
  globalLexical: Map<string, GlobalCell>,
  name: string,
  value: unknown,
  strict: boolean,
): void {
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
}

export function typeofGlobalValue(
  globals: Record<string, unknown>,
  globalLexical: Map<string, GlobalCell>,
  name: string,
): string {
  const cell = globalLexical.get(name);
  if (cell !== undefined) {
    if (cell.value === TDZ) {
      throw new ReferenceError(`Cannot access '${name}' before initialization`);
    }
    return typeof cell.value;
  }
  if (!(name in globals)) return 'undefined';
  return typeof globals[name];
}

/** One non-number anywhere makes the whole slot array PACKED_ELEMENTS. */
export function makeMixedSlotFile(count: number): number[] {
  const slots = new Array<number>(count).fill(0);
  if (count > 0) {
    (slots as unknown[])[count - 1] = undefined;
  }
  return slots;
}
