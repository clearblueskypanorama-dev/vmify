import { Op } from '../../isa/spec.js';
import { deriveSubSeed } from '../../mutation/seed.js';

/**
 * Handler-level MBA (`M3.3b`) and the canonical `Int32` expressions shared by
 * merged handlers. Only `ADD_I32`, `SUB_I32` and `BIT_XOR` get variants; every
 * identity is bit-exact on 32-bit inputs and keeps JS number coercions equal to
 * the canonical handler.
 */

export interface MbaOptions {
  readonly enabled?: boolean;
  readonly seed?: number;
  /** Optional 1-based variant index override for exhaustive variant testing. */
  readonly variantIndex?: number;
}

type Expression = (left: string, right: string) => string;

const ADD_VARIANTS: readonly Expression[] = [
  (x, y) => `(${x} + ${y}) | 0`,
  (x, y) => `((${x} ^ ${y}) + 2 * (${x} & ${y})) | 0`,
  (x, y) => `((${x} | ${y}) + (${x} & ${y})) | 0`,
  (x, y) => `(${x} - (~${y}) - 1) | 0`,
];

const SUB_VARIANTS: readonly Expression[] = [
  (x, y) => `(${x} - ${y}) | 0`,
  (x, y) => `((${x} ^ ${y}) - 2 * (~${x} & ${y})) | 0`,
  (x, y) => `((${x} ^ ~${y}) + 2 * (${x} & ~${y}) + 1) | 0`,
];

const XOR_VARIANTS: readonly Expression[] = [
  (x, y) => `${x} ^ ${y}`,
  (x, y) => `((${x} | ${y}) - (${x} & ${y})) | 0`,
  (x, y) => `(((${x} | 0) + (${y} | 0)) - 2 * (${x} & ${y})) | 0`,
  (x, y) => `((~${x} & ${y}) | (${x} & ~${y}))`,
];

/** Number of non-canonical MBA variants available for `op`. */
export function mbaVariantCount(op: number): number {
  const variants = variantsFor(op);
  return variants === undefined ? 0 : Math.max(0, variants.length - 1);
}

/** Canonical handler expression for a 3-operand Int32 opcode. */
export function int32Expression(
  op: number,
  left: string,
  right: string,
  mba?: MbaOptions,
): string | undefined {
  if (mba?.enabled === true) {
    const variants = variantsFor(op);
    if (variants !== undefined && variants.length > 1) {
      const count = variants.length - 1;
      const index =
        mba.variantIndex !== undefined
          ? 1 + (((mba.variantIndex - 1) % count + count) % count)
          : 1 + (deriveSubSeed(mba.seed ?? 0, `mba:${String(op)}`) % count);
      const body = variants[index]!(left, right);
      if (op === Op.BIT_XOR) {
        return `(typeof ${left} === "number" && typeof ${right} === "number" ? ${body} : ${left} ^ ${right})`;
      }
      const fallback = op === Op.ADD_I32 ? `(${left} + ${right}) | 0` : `(${left} - ${right}) | 0`;
      return `(typeof ${left} === "number" && typeof ${right} === "number" && (${left} | 0) === ${left} && (${right} | 0) === ${right} ? ${body} : ${fallback})`;
    }
  }
  switch (op) {
    case Op.ADD_I32:
      return `(${left} + ${right}) | 0`;
    case Op.SUB_I32:
      return `(${left} - ${right}) | 0`;
    case Op.MUL_I32:
      return `(${left} * ${right}) | 0`;
    case Op.IMUL32:
      return `Math.imul(${left}, ${right})`;
    case Op.BIT_AND:
      return `${left} & ${right}`;
    case Op.BIT_OR:
      return `${left} | ${right}`;
    case Op.BIT_XOR:
      return `${left} ^ ${right}`;
    case Op.SHL:
      return `${left} << ${right}`;
    case Op.SHR:
      return `${left} >> ${right}`;
    case Op.USHR:
      return `${left} >>> ${right}`;
    case Op.LT:
      return `${left} < ${right}`;
    case Op.LTE:
      return `${left} <= ${right}`;
    case Op.GT:
      return `${left} > ${right}`;
    case Op.GTE:
      return `${left} >= ${right}`;
    case Op.SEQ:
      return `${left} === ${right}`;
    default:
      return undefined;
  }
}

function variantsFor(op: number): readonly Expression[] | undefined {
  if (op === Op.ADD_I32) return ADD_VARIANTS;
  if (op === Op.SUB_I32) return SUB_VARIANTS;
  if (op === Op.BIT_XOR) return XOR_VARIANTS;
  return undefined;
}
