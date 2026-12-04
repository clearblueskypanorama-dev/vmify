import type { JsExpr } from './nodes.js';

/**
 * JS operator precedence used only by the printer. The printer derives every
 * parenthesis from this table, so callers never encode grouping in strings.
 */

export const PREC = {
  seq: 1,
  assign: 2,
  cond: 3,
  nullish: 4,
  or: 5,
  and: 6,
  bitor: 7,
  bitxor: 8,
  bitand: 9,
  equality: 10,
  relational: 11,
  shift: 12,
  additive: 13,
  multiplicative: 14,
  exponent: 15,
  unary: 16,
  update: 17,
  call: 18,
  primary: 19,
} as const;

const BIN_PRECEDENCE: Readonly<Record<string, number>> = {
  '??': PREC.nullish,
  '||': PREC.or,
  '&&': PREC.and,
  '|': PREC.bitor,
  '^': PREC.bitxor,
  '&': PREC.bitand,
  '==': PREC.equality,
  '!=': PREC.equality,
  '===': PREC.equality,
  '!==': PREC.equality,
  '<': PREC.relational,
  '>': PREC.relational,
  '<=': PREC.relational,
  '>=': PREC.relational,
  in: PREC.relational,
  instanceof: PREC.relational,
  '<<': PREC.shift,
  '>>': PREC.shift,
  '>>>': PREC.shift,
  '+': PREC.additive,
  '-': PREC.additive,
  '*': PREC.multiplicative,
  '/': PREC.multiplicative,
  '%': PREC.multiplicative,
  '**': PREC.exponent,
};

const RIGHT_ASSOCIATIVE: ReadonlySet<string> = new Set(['??', '**']);

export function binPrecedence(op: string): number {
  return BIN_PRECEDENCE[op] ?? PREC.primary;
}

export function isRightAssociative(op: string): boolean {
  return RIGHT_ASSOCIATIVE.has(op);
}

/** Precedence of an expression as a whole. */
export function precedenceOf(expr: JsExpr): number {
  switch (expr.kind) {
    case 'id':
    case 'global':
    case 'lit':
    case 'array':
    case 'object':
    case 'regexp':
      return PREC.primary;
    case 'raw_prop':
    case 'index':
      return PREC.call;
    case 'call':
    case 'new':
      return PREC.call;
    case 'unary':
      return PREC.unary;
    case 'bin':
      return binPrecedence(expr.op);
    case 'cond':
      return PREC.cond;
    case 'assign':
      return PREC.assign;
    case 'seq':
      return PREC.seq;
    case 'fn':
      // Arrow and function expressions behave like assignment-level operands.
      return PREC.assign;
    default:
      return PREC.primary;
  }
}
