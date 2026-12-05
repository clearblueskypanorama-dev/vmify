import type { OperandKind } from './spec.js';

/**
 * Ephemeral dynamic superoperators (`M3.3`, `docs/IR.md` §4.16).
 *
 * Logical ids `128..135` are hot-loop fused windows and `136..143` are cold
 * semantic superops (`V2-8b-2`). Neither is part of the permanent `OPS` table;
 * both are defined by `VmProgram.superops` and permuted per engine by
 * `EngineMaps` just like static opcodes. Single-use intermediate registers
 * within a fused window fold into handler-local temporaries (`kind: 'temp'`)
 * instead of round-tripping through `slots`.
 */
export const DYNAMIC_SUPEROP_BASE = 128;
export const MAX_DYNAMIC_SUPEROPS = 8;
export const COLD_SUPEROP_BASE = 136;
export const MAX_COLD_SUPEROPS = 8;
export const MAX_SUPEROPS = MAX_DYNAMIC_SUPEROPS + MAX_COLD_SUPEROPS;

/** Cold semantic templates; ids are fixed so the arm builder can branch on them. */
export type ColdSuperopTemplate = 'load-global-prop' | 'get-prop-const' | 'const-add-i32';

export interface ColdSuperopDefinition {
  readonly template: ColdSuperopTemplate;
  readonly id: number;
  readonly operands: readonly OperandKind[];
}

export const COLD_SUPEROPS: readonly ColdSuperopDefinition[] = [
  { template: 'load-global-prop', id: COLD_SUPEROP_BASE, operands: ['W', 'C', 'C'] },
  { template: 'get-prop-const', id: COLD_SUPEROP_BASE + 1, operands: ['W', 'R', 'C'] },
  { template: 'const-add-i32', id: COLD_SUPEROP_BASE + 2, operands: ['W', 'R', 'C'] },
];

export function coldSuperop(template: ColdSuperopTemplate): ColdSuperopDefinition {
  const definition = COLD_SUPEROPS.find((entry) => entry.template === template);
  if (definition === undefined) throw new RangeError(`unknown cold superop template ${template}`);
  return definition;
}

/** Reference to either an emitted bytecode operand word or an internal temp. */
export type DynamicSuperopArg =
  | { readonly kind: 'operand'; readonly index: number }
  | { readonly kind: 'temp'; readonly index: number };

/** One fused step; `dst` and `inputs` address operands or internal temps. */
export interface DynamicSuperopStep {
  readonly op: number;
  readonly dst: DynamicSuperopArg;
  readonly inputs: readonly DynamicSuperopArg[];
}

export interface DynamicSuperopSpec {
  readonly id: number;
  readonly operands: readonly OperandKind[];
  readonly steps: readonly DynamicSuperopStep[];
  /**
   * Cold template kind (`V2-8b-2`). When set, `steps` only describes read/write
   * effects for validation; the arm builder emits the template body directly.
   */
  readonly template?: ColdSuperopTemplate;
}

/** One fused IR op run, replayed by pass B. */
export interface DynamicSuperopSite {
  /** Index of the first covered op in the original block. */
  readonly start: number;
  readonly length: number;
  /** Original logical `Op` sequence covered by this site, for pass-B verification. */
  readonly sourceOps: readonly number[];
  readonly spec: DynamicSuperopSpec;
  /** Operand words in spec order (logical slots before `π`). */
  readonly words: readonly number[];
}

export type DynamicSuperopSites = ReadonlyMap<number, readonly DynamicSuperopSite[]>;

export function isDynamicSuperopId(op: number): boolean {
  return op >= DYNAMIC_SUPEROP_BASE && op < DYNAMIC_SUPEROP_BASE + MAX_DYNAMIC_SUPEROPS;
}

/** Any ephemeral superop id, hot (`128..135`) or cold (`136..143`). */
export function isSuperopId(op: number): boolean {
  return op >= DYNAMIC_SUPEROP_BASE && op < DYNAMIC_SUPEROP_BASE + MAX_SUPEROPS;
}

export function dynamicSuperopSpec(
  superops: readonly DynamicSuperopSpec[] | undefined,
  op: number,
): DynamicSuperopSpec | undefined {
  if (!isSuperopId(op) || superops === undefined) return undefined;
  return superops.find((spec) => spec.id === op);
}

export function dynamicSuperopSize(spec: DynamicSuperopSpec): number {
  return 1 + spec.operands.length;
}
