import type { FeaturePlugin } from '../../pipeline/types.js';

/**
 * Vertical owner of post-`await` mesh handoffs (`V2-8f`).
 *
 * f-1 only fixes the plugin identity. The hop budget, resume plumbing and
 * `hopStats` move here in f-5.
 */
export interface AsyncHopOptions {
  readonly seed: number;
  readonly budget: number;
  readonly allowPrelude: boolean;
}

export function asyncHopPlugin(_options: AsyncHopOptions): FeaturePlugin<AsyncHopOptions> {
  return { id: 'async-hop' };
}
