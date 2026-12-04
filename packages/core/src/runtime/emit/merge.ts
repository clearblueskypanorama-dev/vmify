import { Op, definitionOf } from '../../isa/spec.js';
import { createSeededPrng } from '../../mutation/prng.js';
import { deriveSubSeed } from '../../mutation/seed.js';
import { int32Expression } from './mba.js';

/**
 * Fallthrough merged handlers (`M3.3b`).
 *
 * Only `W,R,R` arithmetic/comparison ops participate, so every member shares
 * operand decode and `pc += 4`. The physical `case` labels stay unique; the
 * shared body branches on `_p` and the strict `enc`/`dec` bijection is intact.
 */

const MERGEABLE: ReadonlySet<number> = new Set([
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

/** Formats one shared `case` block for a merged group. */
export function formatMergedArm(
  group: readonly number[],
  physicalOf: (logical: number) => number,
): string {
  const labels = group.map((op) => `case ${String(physicalOf(op))}:`).join(' ');
  const expressions = group.map((op) => int32Expression(op, 's[a]', 's[b]')!);
  let value = expressions[expressions.length - 1]!;
  for (let index = expressions.length - 2; index >= 0; index--) {
    value = `_p === ${String(physicalOf(group[index]!))} ? ${expressions[index]!} : ${value}`;
  }
  return `${labels} { const _p = c[pc], d = c[pc+1], a = c[pc+2], b = c[pc+3]; s[d] = ${value}; pc += 4; break; }`;
}
