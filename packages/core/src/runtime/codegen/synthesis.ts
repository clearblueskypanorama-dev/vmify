import { Op } from '../../isa/spec.js';

/**
 * Lv.2 handler synthesis options (`M4.5`, `ADR-0008` `D36`).
 *
 * The support helper itself lives in `codec/runtime-helpers.ts`
 * (`buildSynthesisHelper`, `V2-7c-2b`); this module only owns the build-time
 * predicate the emitter uses to decide whether a bundle needs it.
 */

export interface SynthesisOptions {
  readonly seed: number;
}

const TARGETS = [Op.ADD_I32, Op.SUB_I32, Op.BIT_XOR] as const;

export function hasSynthesisTarget(used: ReadonlySet<number>): boolean {
  return TARGETS.some((op) => used.has(op));
}
