/**
 * Shared transposition-spine codec for the chaos engines (`D29`).
 *
 * Engine 3 stores `[u16 count][(tag, operand...)*]`; engine 4 inserts an
 * 8-byte DAG input header after the count. Both use the same self-inverse
 * steps, so the encoder and byte layout live here once.
 */

export const MAX_REDUCTION_STEPS = 0xffff;

export const SPINE_TAG_C = 0;
export const SPINE_TAG_B = 1;
export const SPINE_TAG_S = 2;
export const SPINE_TAG_K = 3;
export const SPINE_TAG_I = 4;

export interface SpineStep {
  readonly tag: number;
  readonly i: number;
  readonly j: number;
}

export function spineStepMix(step: number, tag: number, i: number, j: number): number {
  return ((tag << 24) | (i << 16) | (j << 8) | (step & 255)) >>> 0;
}

export function resolveSpineStepCount(prog: Uint8Array): number {
  if (prog.length < 2) return 0;
  return Math.min(prog[0]! | (prog[1]! << 8), MAX_REDUCTION_STEPS);
}

function nextRandom(state: number): number {
  let x = state >>> 0 || 0x6d2b79f5;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  return x >>> 0;
}

function decoySteps(state: number, slotCount: number): SpineStep[] {
  if (slotCount < 2) return [{ tag: SPINE_TAG_I, i: 0, j: 0 }];
  const a = (state >>> 8) % slotCount;
  const b = (state >>> 16) % slotCount;
  switch (state % 5) {
    case 0:
      return [{ tag: SPINE_TAG_I, i: 0, j: 0 }];
    case 1:
      return [{ tag: SPINE_TAG_K, i: a, j: 0 }];
    case 2:
      return a + 1 < slotCount
        ? [
            { tag: SPINE_TAG_C, i: a, j: 0 },
            { tag: SPINE_TAG_C, i: a, j: 0 },
          ]
        : [{ tag: SPINE_TAG_I, i: 0, j: 0 }];
    case 3:
      return a + 2 < slotCount
        ? [
            { tag: SPINE_TAG_B, i: a, j: 0 },
            { tag: SPINE_TAG_B, i: a, j: 0 },
          ]
        : [{ tag: SPINE_TAG_I, i: 0, j: 0 }];
    default:
      return a !== b
        ? [
            { tag: SPINE_TAG_S, i: a, j: b },
            { tag: SPINE_TAG_S, i: a, j: b },
          ]
        : [{ tag: SPINE_TAG_I, i: 0, j: 0 }];
  }
}

/**
 * Encodes `order` (`out[w] = in[order[w]]`) as adjacent transpositions, then
 * interleaves seeded decoys. Decoys are identity steps or duplicated
 * self-inverse swaps, so they never change the final layout.
 */
export function encodeSpineSteps(
  slotCount: number,
  order: readonly number[],
  seed: number,
): SpineStep[] {
  const current = Array.from({ length: slotCount }, (_, index) => index);
  const base: SpineStep[] = [];
  for (let target = 0; target < slotCount; target++) {
    const wanted = order[target] ?? target;
    let position = target;
    while (position < slotCount && current[position] !== wanted) position++;
    if (position >= slotCount) continue;
    while (position > target) {
      const previous = current[position - 1]!;
      current[position - 1] = current[position]!;
      current[position] = previous;
      base.push({ tag: SPINE_TAG_C, i: position - 1, j: 0 });
      position--;
    }
  }

  const steps: SpineStep[] = [];
  let state = nextRandom(seed ^ 0x2f6e2b1);
  for (const step of base) {
    state = nextRandom(state);
    if ((state & 3) === 0 && steps.length + 3 <= MAX_REDUCTION_STEPS) {
      steps.push(...decoySteps(state, slotCount));
    }
    steps.push(step);
  }
  if (steps.length < MAX_REDUCTION_STEPS) {
    state = nextRandom(state);
    if ((state & 7) === 0) steps.push({ tag: SPINE_TAG_I, i: 0, j: 0 });
  }
  return steps;
}

/** Byte offset just past the last spine step (`offset` is the first step). */
export function spineStepEnd(prog: Uint8Array, offset = 2): number {
  const count = resolveSpineStepCount(prog);
  let pc = offset;
  for (let step = 0; step < count && pc < prog.length; step++) {
    const tag = prog[pc++]!;
    if (tag < 4) pc++;
    if (tag === SPINE_TAG_S) pc++;
  }
  return pc;
}

/** Writes `[u16 count][header bytes][steps]`. */
export function encodeSpineProgram(
  steps: readonly SpineStep[],
  header: readonly number[] = [],
): Uint8Array {
  let length = 2 + header.length;
  for (const step of steps) {
    length += 1 + (step.tag < 4 ? 1 : 0) + (step.tag === SPINE_TAG_S ? 1 : 0);
  }
  const prog = new Uint8Array(length);
  prog[0] = steps.length & 255;
  prog[1] = (steps.length >>> 8) & 255;
  let pc = 2;
  for (const byte of header) prog[pc++] = byte & 255;
  for (const step of steps) {
    prog[pc++] = step.tag & 255;
    if (step.tag < 4) prog[pc++] = step.i & 255;
    if (step.tag === SPINE_TAG_S) prog[pc++] = step.j & 255;
  }
  return prog;
}
