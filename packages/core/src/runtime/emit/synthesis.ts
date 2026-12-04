import { deriveSubSeed } from '../../mutation/seed.js';
import { Op } from '../../isa/spec.js';
import { int32Expression, type MbaOptions } from './mba.js';

/**
 * Lv.2 handler synthesis (`M4.5`, `ADR-0008` `D36`).
 *
 * Only the three MBA-target arithmetic handlers are synthesized; the dispatcher
 * skeleton stays static. The source text is emitted as masked character codes
 * and decoded once at IIFE init, so a session/epoch pays a single
 * `new Function`. When the host blocks it the runtime keeps the inline static
 * handlers and reports `fallback-static`.
 */

export interface SynthesisOptions {
  readonly seed: number;
  readonly mba?: MbaOptions;
}

const TARGETS = [Op.ADD_I32, Op.SUB_I32, Op.BIT_XOR] as const;
const PROPERTIES = ['a', 's', 'x'] as const;
const MASK_STEP = 131;

export function hasSynthesisTarget(used: ReadonlySet<number>): boolean {
  return TARGETS.some((op) => used.has(op));
}

/** Call expression for a synthesized handler, or `undefined` when not targeted. */
export function synthesisCall(
  synthesis: SynthesisOptions | undefined,
  op: number,
  left: string,
  right: string,
): string | undefined {
  if (synthesis === undefined) return undefined;
  const index = TARGETS.indexOf(op as (typeof TARGETS)[number]);
  if (index < 0) return undefined;
  return `_sy.${PROPERTIES[index]}(${left}, ${right})`;
}

export function emitSynthesisSupport(synthesis: SynthesisOptions): string[] {
  const expressions = TARGETS.map((op) =>
    int32Expression(op, 'x', 'y', synthesis.mba)!,
  );
  const source = `return {${TARGETS.map(
    (_, index) => `${PROPERTIES[index]}:(x,y)=>${expressions[index]}`,
  ).join(',')}};`;
  const key = deriveSubSeed(synthesis.seed, 'synthesis') >>> 0;
  const masked = Array.from(source, (char, index) =>
    (char.charCodeAt(0) ^ ((key + index * MASK_STEP) & 255)) & 255,
  );
  const fallbacks = TARGETS.map(
    (_, index) => `${PROPERTIES[index]}:(x,y)=>${expressions[index]}`,
  ).join(',');
  return [
    `  const _SB = [${masked.join(',')}];`,
    '  const _sy = (() => {',
    '    try {',
    '      let _ss = "";',
    `      for (let i = 0; i < _SB.length; i++) _ss += String.fromCharCode(_SB[i] ^ ((${String(key)} + i * ${String(MASK_STEP)}) & 255));`,
    '      const _o = new Function(_ss)();',
    '      return { a: _o.a, s: _o.s, x: _o.x, m: "synthesized" };',
    '    } catch (_e) {',
    `      return { ${fallbacks}, m: "fallback-static" };`,
    '    }',
    '  })();',
  ];
}
