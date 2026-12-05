import type { MeshProfile } from '../../mesh/profile.js';
import type { FeaturePlugin } from '../../pipeline/types.js';

/**
 * Vertical owner of per-call string LUT decoding (`V2-8f`).
 *
 * f-1 only registers the plugin and its `key-blinding` dependency. The epoch
 * frame fields, `_ck` reader and `_xl` release move here in f-3.
 */
export interface PerCallLutOptions {
  readonly mode: MeshProfile['keyBlindingMode'];
  readonly seed: number;
}

export function perCallLutPlugin(
  _options: PerCallLutOptions,
): FeaturePlugin<PerCallLutOptions> {
  return { id: 'per-call-lut', requires: ['key-blinding'] };
}
