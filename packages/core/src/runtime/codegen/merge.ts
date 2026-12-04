import { Op, definitionOf } from '../../isa/spec.js';
import { createSeededPrng } from '../../mutation/prng.js';
import { deriveSubSeed } from '../../mutation/seed.js';
import { int32Expression, type MbaOptions } from './mba.js';

/**
 * Fallthrough merged handlers (`M3.3b`).
 *
 * Ops with identical operand layouts (`W,R,R`, `W,R`, `W,C`, `W`) share
 * operand decode and `pc` advance inside one `case` block. Every physical
 * `case` label stays unique; the shared body branches on `_p`, keeping the
 * `enc`/`dec` bijection strict and preserving MBA on merged Int32 ops.
 */

const MERGEABLE: ReadonlySet<number> = new Set([
  // W,R,R (4 words)
  Op.ADD_I32,
  Op.SUB_I32,
  Op.MUL_I32,
  Op.IMUL32,
  Op.BIT_AND,
  Op.BIT_OR,
  Op.BIT_XOR,
  Op.SHL,
  Op.SHR,
  Op.USHR,
  Op.LT,
  Op.LTE,
  Op.GT,
  Op.GTE,
  Op.SEQ,
  Op.ADD_ANY,
  Op.SUB_ANY,
  Op.MUL_ANY,
  Op.DIV_ANY,
  Op.MOD_ANY,
  Op.POW_ANY,
  Op.EQ,
  Op.NEQ,
  Op.SNEQ,
  Op.IN,
  // W,R (3 words)
  Op.MOV,
  Op.NEG,
  Op.POS,
  Op.NOT,
  Op.BIT_NOT,
  Op.CELL_NEW,
  // W,C (3 words)
  Op.CONST,
  Op.LOAD_GLOBAL,
  Op.TYPEOF_GLOBAL,
  // W (2 words)
  Op.LOAD_UNINIT,
  Op.GET_THIS,
  Op.OBJ_NEW,
]);

/** Deterministically groups same-signature cold ops into 2–3 label blocks. */
export function selectMergeGroups(
  opcodes: readonly number[],
  seed: number,
): number[][] {
  const bySignature = new Map<string, number[]>();
  for (const op of opcodes) {
    if (!MERGEABLE.has(op)) continue;
    const definition = definitionOf(op);
    if (definition === undefined) continue;
    const key = definition.operands.join(',');
    let list = bySignature.get(key);
    if (list === undefined) {
      list = [];
      bySignature.set(key, list);
    }
    list.push(op);
  }

  const groups: number[][] = [];
  for (const key of [...bySignature.keys()].sort()) {
    const list = bySignature.get(key)!;
    if (list.length < 2) continue;
    const ordered = [...list].sort((left, right) => left - right);
    const prng = createSeededPrng(deriveSubSeed(seed, `merge:${key}`));
    for (let index = ordered.length - 1; index > 0; index--) {
      const swap = prng.nextInt(index + 1);
      const value = ordered[index]!;
      ordered[index] = ordered[swap]!;
      ordered[swap] = value;
    }
    let index = 0;
    while (index + 3 <= ordered.length) {
      groups.push(ordered.slice(index, index + 3));
      index += 3;
    }
    while (index + 2 <= ordered.length) {
      groups.push(ordered.slice(index, index + 2));
      index += 2;
    }
  }
  return groups;
}

function mergedExpression(
  op: number,
  signature: string,
  perCall: boolean,
  mba?: MbaOptions,
): string {
  if (signature === 'W,R,R') {
    const int32 = int32Expression(op, '_x', '_y', mba);
    if (int32 !== undefined) return int32;
    switch (op) {
      case Op.ADD_ANY:
        return '_x + _y';
      case Op.SUB_ANY:
        return '_x - _y';
      case Op.MUL_ANY:
        return '_x * _y';
      case Op.DIV_ANY:
        return '_x / _y';
      case Op.MOD_ANY:
        return '_x % _y';
      case Op.POW_ANY:
        return '_x ** _y';
      case Op.EQ:
        return '_x == _y';
      case Op.NEQ:
        return '_x != _y';
      case Op.SNEQ:
        return '_x !== _y';
      case Op.IN:
        return 'Reflect.has(_y, _x)';
      default:
        break;
    }
  } else if (signature === 'W,R') {
    switch (op) {
      case Op.MOV:
        return '_x';
      case Op.NEG:
        return '-_x';
      case Op.POS:
        return '+_x';
      case Op.NOT:
        return '!_x';
      case Op.BIT_NOT:
        return '~_x';
      case Op.CELL_NEW:
        return '{ value: _x }';
      default:
        break;
    }
  } else if (signature === 'W,C') {
    const at = perCall ? '_ck(f, _a)' : 'k[_a]';
    switch (op) {
      case Op.CONST:
        return at;
      case Op.LOAD_GLOBAL:
        return `_lg(ctx, ${at})`;
      case Op.TYPEOF_GLOBAL:
        return `_tg(ctx, ${at})`;
      default:
        break;
    }
  } else if (signature === 'W') {
    switch (op) {
      case Op.LOAD_UNINIT:
        return '_T';
      case Op.GET_THIS:
        return 'tv';
      case Op.OBJ_NEW:
        return '{}';
      default:
        break;
    }
  }
  throw new RangeError(`unsupported merged opcode ${String(op)} (${signature})`);
}

/** Formats one shared `case` block for a merged group. */
export function formatMergedArm(
  group: readonly number[],
  physicalOf: (logical: number) => number,
  perCall: boolean,
  mba?: MbaOptions,
): string {
  const firstDef = definitionOf(group[0]!);
  if (firstDef === undefined) {
    throw new RangeError(`unknown merged opcode ${String(group[0])}`);
  }
  const signature = firstDef.operands.join(',');
  const labels = group.map((op) => `case ${String(physicalOf(op))}:`).join(' ');
  const expressions = group.map((op) => mergedExpression(op, signature, perCall, mba));
  let value = expressions[expressions.length - 1]!;
  for (let index = expressions.length - 2; index >= 0; index--) {
    value = `_p === ${String(physicalOf(group[index]!))} ? ${expressions[index]!} : ${value}`;
  }
  if (signature === 'W,R,R') {
    return `${labels} { const _p = c[pc], d = c[pc+1], _x = s[c[pc+2]], _y = s[c[pc+3]]; s[d] = ${value}; pc += 4; break; }`;
  }
  if (signature === 'W,R') {
    return `${labels} { const _p = c[pc], d = c[pc+1], _x = s[c[pc+2]]; s[d] = ${value}; pc += 3; break; }`;
  }
  if (signature === 'W,C') {
    return `${labels} { const _p = c[pc], d = c[pc+1], _a = c[pc+2]; s[d] = ${value}; pc += 3; break; }`;
  }
  if (signature === 'W') {
    return `${labels} { const _p = c[pc], d = c[pc+1]; s[d] = ${value}; pc += 2; break; }`;
  }
  throw new RangeError(`unsupported merged signature ${signature}`);
}
