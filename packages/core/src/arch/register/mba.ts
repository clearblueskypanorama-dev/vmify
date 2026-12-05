import type { JsExpr } from '../../js-ast/nodes.js';
import { deriveSubSeed } from '../../mutation/seed.js';

/**
 * v2 handler MBA (`V2-5a`, `docs/IR.md` §4.29).
 *
 * The formulas mirror `runtime/emit/mba.ts`; the v1 emitter keeps its string
 * templates and this module builds the same identities in JsAst. Guards stay
 * on the outside so BigInt, `-0`, `NaN` and object coercion take the canonical
 * path with exactly one `valueOf` call.
 */

export type Int32Op = 'ADD_I32' | 'SUB_I32' | 'BIT_XOR';

/** Seeded MBA selection shared by the handler emitter and merged arms. */
export interface MbaOptions {
  readonly enabled?: boolean;
  readonly seed?: number;
  /** Optional 1-based variant index override for exhaustive variant testing. */
  readonly variantIndex?: number;
}

type Variant = (x: JsExpr, y: JsExpr) => JsExpr;

const lit = (value: number): JsExpr => ({ kind: 'lit', value });
const bin = (op: string, left: JsExpr, right: JsExpr): JsExpr => ({
  kind: 'bin',
  op,
  left,
  right,
});
const un = (op: '~' | 'typeof', arg: JsExpr): JsExpr => ({ kind: 'unary', op, arg });
const cond = (test: JsExpr, cons: JsExpr, alt: JsExpr): JsExpr => ({
  kind: 'cond',
  test,
  cons,
  alt,
});
const int32 = (value: JsExpr): JsExpr => bin('|', value, lit(0));

const ADD_VARIANTS: readonly Variant[] = [
  (x, y) => int32(bin('+', x, y)),
  (x, y) => int32(bin('+', bin('^', x, y), bin('*', lit(2), bin('&', x, y)))),
  (x, y) => int32(bin('+', bin('|', x, y), bin('&', x, y))),
  (x, y) => int32(bin('-', bin('-', x, un('~', y)), lit(1))),
];

const SUB_VARIANTS: readonly Variant[] = [
  (x, y) => int32(bin('-', x, y)),
  (x, y) => int32(bin('-', bin('^', x, y), bin('*', lit(2), bin('&', un('~', x), y)))),
  (x, y) =>
    int32(
      bin(
        '+',
        bin('^', x, un('~', y)),
        bin('+', bin('*', lit(2), bin('&', x, un('~', y))), lit(1)),
      ),
    ),
];

const XOR_VARIANTS: readonly Variant[] = [
  (x, y) => bin('^', x, y),
  (x, y) => int32(bin('-', bin('|', x, y), bin('&', x, y))),
  (x, y) =>
    int32(bin('-', bin('+', int32(x), int32(y)), bin('*', lit(2), bin('&', x, y)))),
  (x, y) => bin('|', bin('&', un('~', x), y), bin('&', x, un('~', y))),
];

function variantsFor(op: Int32Op): readonly Variant[] {
  if (op === 'ADD_I32') return ADD_VARIANTS;
  if (op === 'SUB_I32') return SUB_VARIANTS;
  return XOR_VARIANTS;
}

function selectedVariant(op: Int32Op, seed: number): Variant {
  const variants = variantsFor(op);
  const count = variants.length - 1;
  const index = 1 + (deriveSubSeed(seed, `mba:${op}`) % count);
  return variants[index]!;
}

function guarded(op: Int32Op, body: JsExpr, x: JsExpr, y: JsExpr): JsExpr {
  const numbers = bin(
    '&&',
    bin('===', un('typeof', x), { kind: 'lit', value: 'number' }),
    bin('===', un('typeof', y), { kind: 'lit', value: 'number' }),
  );
  if (op === 'BIT_XOR') {
    return cond(numbers, body, bin('^', x, y));
  }
  const integral = bin(
    '&&',
    bin('===', bin('|', x, lit(0)), x),
    bin('===', bin('|', y, lit(0)), y),
  );
  const fallback =
    op === 'ADD_I32' ? int32(bin('+', x, y)) : int32(bin('-', x, y));
  return cond(bin('&&', numbers, integral), body, fallback);
}

/** Wraps the canonical Int32 emitter with seeded MBA variants. */
export function wrapInt32Mba(
  next: (op: Int32Op, lhs: JsExpr, rhs: JsExpr) => JsExpr,
  seed: number,
): (op: Int32Op, lhs: JsExpr, rhs: JsExpr) => JsExpr {
  const selected = new Map<Int32Op, Variant>([
    ['ADD_I32', selectedVariant('ADD_I32', seed)],
    ['SUB_I32', selectedVariant('SUB_I32', seed)],
    ['BIT_XOR', selectedVariant('BIT_XOR', seed)],
  ]);
  return (op, lhs, rhs) => {
    const variant = selected.get(op);
    if (variant === undefined) return next(op, lhs, rhs);
    return guarded(op, variant(lhs, rhs), lhs, rhs);
  };
}
