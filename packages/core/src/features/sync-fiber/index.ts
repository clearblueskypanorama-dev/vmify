import type { FeaturePlugin } from '../../pipeline/types.js';

/**
 * Vertical owner of sync cooperative fiber interleaving (`V2-8f`).
 *
 * f-1 only fixes the plugin identity. The slice budget, decoy scheduler and
 * reversible decoy leases move here in f-5.
 */
export interface SyncFiberOptions {
  readonly seed: number;
  readonly budget: number;
  readonly ratio: number;
}

export function syncFiberPlugin(_options: SyncFiberOptions): FeaturePlugin<SyncFiberOptions> {
  return { id: 'sync-fiber' };
}
