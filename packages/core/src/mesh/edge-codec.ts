/**
 * Chaos edge codec keys (`V2-8d`).
 *
 * Incoming codecs are keyed by their target block because every edge into that
 * block shares the same encode. Outgoing codecs are keyed by the destination so
 * a compiler-inserted bridge block still resolves to the original branch.
 */

export function encodeCodecKey(
  fnId: number,
  targetNode: number,
  targetBlock: number,
): string {
  return `e:${String(fnId)}:${String(targetNode)}:g${String(targetBlock)}`;
}

export function decodeCodecKey(
  fnId: number,
  sourceNode: number,
  targetNode: number,
  targetBlock: number,
): string {
  return `d:${String(fnId)}:${String(sourceNode)}>${String(targetNode)}:g${String(targetBlock)}`;
}
