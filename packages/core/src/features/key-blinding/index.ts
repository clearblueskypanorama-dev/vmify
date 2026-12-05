import type { MeshProfile } from '../../mesh/profile.js';
import type { FeaturePlugin } from '../../pipeline/types.js';

/**
 * Vertical owner of literal string blinding (`V2-8f`).
 *
 * f-1 fixes the plugin identity and ordering. The `_bs` pre-table reader and
 * `wrapConstEmit` wiring move here in f-2.
 */
export interface KeyBlindingOptions {
  readonly mode: MeshProfile['keyBlindingMode'];
  readonly seed: number;
}

export function keyBlindingPlugin(
  _options: KeyBlindingOptions,
): FeaturePlugin<KeyBlindingOptions> {
  return { id: 'key-blinding' };
}
