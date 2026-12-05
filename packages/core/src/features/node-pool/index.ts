import type { FeaturePlugin } from '../../pipeline/types.js';

/**
 * Vertical owner of the sealed resident-node LRU pool (`V2-8f`).
 *
 * f-1 only registers the `integrity-seal` dependency. The `_na`/`_nr`/`_ne`
 * helpers, `resolveFrameCode` and catch-transfer rewrites move here in f-3.
 */
export interface NodePoolOptions {
  readonly seed: number;
  readonly maxResidentNodes: number;
}

export function nodePoolPlugin(_options: NodePoolOptions): FeaturePlugin<NodePoolOptions> {
  return { id: 'node-pool', requires: ['integrity-seal'] };
}
