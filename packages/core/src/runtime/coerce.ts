// Host-delegated operators. The casts are type-level only: the runtime values are
// whatever a slot holds, which is exactly what the JS operator must see.
export const addAny = (a: unknown, b: unknown): unknown => (a as number) + (b as number);
export const subtractAny = (a: unknown, b: unknown): unknown => (a as number) - (b as number);
export const multiplyAny = (a: unknown, b: unknown): unknown => (a as number) * (b as number);
export const divideAny = (a: unknown, b: unknown): unknown => (a as number) / (b as number);
export const moduloAny = (a: unknown, b: unknown): unknown => (a as number) % (b as number);
export const powerAny = (a: unknown, b: unknown): unknown => (a as number) ** (b as number);
export const looseEquals = (a: unknown, b: unknown): boolean => (a as number) == (b as number);
export const strictNotEquals = (a: unknown, b: unknown): boolean => (a as number) !== (b as number);

/** `ToPrimitive(value, hint number)`: @@toPrimitive, then valueOf, then toString. */
export function toPrimitiveNumber(value: unknown): unknown {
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
export function toNumeric(value: unknown): number | bigint {
  const primitive = toPrimitiveNumber(value);
  return typeof primitive === 'bigint' ? primitive : Number(primitive);
}

export function stepNumeric(value: unknown, delta: 1 | -1): number | bigint {
  const numeric = toNumeric(value);
  return typeof numeric === 'bigint' ? numeric + BigInt(delta) : numeric + delta;
}
