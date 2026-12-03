import type { SlotFile } from './types.js';

/** Copies a slot file while preserving its concrete backing kind. */
export function copySlotFile(slots: SlotFile): SlotFile {
  if (slots instanceof Float64Array) return new Float64Array(slots);
  if (slots instanceof Int32Array) return new Int32Array(slots);
  return slots.slice();
}

/**
 * Moves `slots` from one node's physical layout into another's:
 * `next[π_to[i]] = slots[π_from[i]]`. Called only at node boundaries, so the
 * hot loop pays nothing.
 */
export function remapSlots(
  slots: SlotFile,
  from: readonly number[] | undefined,
  to: readonly number[] | undefined,
): SlotFile {
  if (from === undefined || to === undefined || from === to) return slots;
  const length = slots.length;
  const next: SlotFile =
    slots instanceof Float64Array
      ? new Float64Array(length)
      : slots instanceof Int32Array
        ? new Int32Array(length)
        : new Array<unknown>(length);
  for (let index = 0; index < length; index++) {
    next[to[index] ?? index] = slots[from[index] ?? index];
  }
  return next;
}
