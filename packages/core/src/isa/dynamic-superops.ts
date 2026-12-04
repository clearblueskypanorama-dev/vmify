import type { OperandKind } from './spec.js';

/**
 * Ephemeral dynamic superoperators (`M3.3`, `docs/IR.md` §4.16).
 *
 * Logical ids `128..135` are not part of the permanent `OPS` table. They are
 * defined by `VmProgram.superops` and permuted per engine by `EngineMaps` just
 * like static opcodes. Single-use intermediate registers within a fused window
 * fold into handler-local temporaries (`kind: 'temp'`) instead of round-tripping
 * through `slots`.
 */
export const DYNAMIC_SUPEROP_BASE = 128;
export const MAX_DYNAMIC_SUPEROPS = 8;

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

export function dynamicSuperopSpec(
  superops: readonly DynamicSuperopSpec[] | undefined,
  op: number,
): DynamicSuperopSpec | undefined {
  if (!isDynamicSuperopId(op) || superops === undefined) return undefined;
  return superops.find((spec) => spec.id === op);
}

export function dynamicSuperopSize(spec: DynamicSuperopSpec): number {
  return 1 + spec.operands.length;
}
