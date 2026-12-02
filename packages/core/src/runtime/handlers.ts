import type { VmFunction, VmHandler } from './types.js';

/** Tables of the active node; falls back to the function for single-node code. */
function tablesOf(
  fn: VmFunction,
  nodeIndex: number,
): { blocks: VmFunction['blocks']; handlers: VmFunction['handlers'] } {
  const node = fn.nodes?.[nodeIndex];
  return node === undefined
    ? { blocks: fn.blocks, handlers: fn.handlers }
    : { blocks: node.blocks, handlers: node.handlers };
}

/** Finds the block containing `pc`, or undefined when the pc is out of range. */
export function blockIdAt(fn: VmFunction, nodeIndex: number, pc: number): number | undefined {
  const { blocks } = tablesOf(fn, nodeIndex);
  if (blocks === undefined || blocks.length === 0) return undefined;
  let low = 0;
  let high = blocks.length - 1;
  let found: number | undefined;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const entry = blocks[mid]!;
    if (entry.offset <= pc) {
      found = entry.id;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

/** Innermost catch handler covering `blockId`, or undefined. */
export function handlerAt(
  fn: VmFunction,
  nodeIndex: number,
  blockId: number,
): VmHandler | undefined {
  const { handlers } = tablesOf(fn, nodeIndex);
  if (handlers === undefined) return undefined;
  let best: VmHandler | undefined;
  let bestSpan = Infinity;
  for (const handler of handlers) {
    if (blockId < handler.tryStart || blockId > handler.tryEnd) continue;
    const span = handler.tryEnd - handler.tryStart;
    if (best === undefined || span < bestSpan) {
      best = handler;
      bestSpan = span;
    }
  }
  return best;
}

export function assertNever(value: never): never {
  throw new RangeError(`Unhandled opcode: ${String(value)}`);
}

export function totalInstructions(counters: Uint32Array): number {
  let total = 0;
  for (const count of counters) {
    total += count;
  }
  return total;
}
