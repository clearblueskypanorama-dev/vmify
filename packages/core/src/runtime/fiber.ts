import { deriveSubSeed } from '../mutation/seed.js';
import { blockIdAt, handlerAt } from './handlers.js';
import type {
  FiberPolicy,
  FiberRuntimeState,
  FiberSliceInfo,
  VmFunction,
} from './types.js';

/**
 * Sync cooperative fiber support (`M4.3`, `ADR-0008` `D32`).
 *
 * The scheduler is deliberately tiny: one state per execution, an `Int32`
 * scratch board shared by maintenance and decoy work, and integer-only math so
 * a slice can never observe or disturb business slots.
 */

export const FIBER_SCRATCH_SIZE = 16;
/** Fixed-point scale for the decoy ratio credit. */
export const FIBER_RATIO_SCALE = 0x10000;

export function createFiberState(policy: FiberPolicy): FiberRuntimeState {
  const seed = deriveSubSeed(policy.seed >>> 0, 'fiber');
  return {
    budget: policy.budget,
    ratioQ: Math.min(
      FIBER_RATIO_SCALE,
      Math.max(0, Math.round(policy.ratio * FIBER_RATIO_SCALE)),
    ),
    business: 0,
    maintenance: 0,
    decoy: 0,
    key: seed | 0,
    random: (seed ^ 0x9e3779b9) | 0,
    scratch: new Int32Array(FIBER_SCRATCH_SIZE),
  };
}

/**
 * Runs one maintenance + decoy slice and returns the next business budget.
 *
 * `businessSteps` is the measured number of VM steps since the previous slice.
 * Decoy work is released from a cumulative credit, so the executed share can
 * never exceed `ratio` even when several slices are requested in a row.
 */
export function runFiberSlice(
  state: FiberRuntimeState,
  businessSteps: number,
  onSlice?: (slice: FiberSliceInfo) => void,
): number {
  state.business += businessSteps;
  const maintenance = state.budget >> 5 || 1;
  const target =
    state.ratioQ === 0
      ? state.decoy
      : Math.floor((state.business * state.ratioQ) / FIBER_RATIO_SCALE);
  let decoy = target - state.decoy;
  if (decoy < 0) decoy = 0;
  if (decoy > state.budget) decoy = state.budget;

  let key = state.key;
  for (let i = 0; i < maintenance; i++) {
    key ^= key >>> 15;
    key = Math.imul(key, 0x2c1b3c6d);
    key ^= key >>> 12;
    const index = (key >>> 0) & (FIBER_SCRATCH_SIZE - 1);
    state.scratch[index] = state.scratch[index]! ^ key;
  }
  state.key = key;

  let random = state.random;
  for (let i = 0; i < decoy; i++) {
    random = (Math.imul(random, 1664525) + 1013904223) | 0;
    const index = (random >>> 28) & (FIBER_SCRATCH_SIZE - 1);
    state.scratch[index] = (state.scratch[index]! + (random ^ (random >>> 13))) | 0;
  }
  state.random = random;

  state.maintenance += maintenance;
  state.decoy += decoy;
  onSlice?.({ business: businessSteps, maintenance, decoy });
  return state.budget;
}

/**
 * True when a slice may run at `pc`. Catch/finally protected ranges are left
 * alone so a slice can never interleave inside an active handler scope.
 */
export function isFiberSafePoint(
  fn: VmFunction,
  nodeIndex: number,
  pc: number,
): boolean {
  const blockId = blockIdAt(fn, nodeIndex, pc);
  return blockId === undefined || handlerAt(fn, nodeIndex, blockId) === undefined;
}
