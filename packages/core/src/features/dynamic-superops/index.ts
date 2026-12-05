import type { FeaturePlugin } from '../../pipeline/types.js';

/**
 * Dynamic superop mining plugin (`V2-5a`).
 *
 * The graph stage only records the request; the register compiler reads the
 * metadata and mines hot-loop windows after block normalization.
 */

export const DYNAMIC_SUPEROPS_METADATA = 'register.dynamicSuperops';

export function dynamicSuperopsPlugin(): FeaturePlugin<void> {
  return {
    id: 'register-dynamic-superops',
    runAfter: ['chaos-canopy'],
    transformGraph(graph) {
      const metadata = new Map(graph.metadata);
      metadata.set(DYNAMIC_SUPEROPS_METADATA, true);
      return { ...graph, metadata };
    },
  };
}
