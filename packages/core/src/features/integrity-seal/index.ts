import type { TamperPolicy } from '../../runtime/types.js';
import type { FeaturePlugin } from '../../pipeline/types.js';

/**
 * Vertical owner of the `INV-C1` node seal and tamper response (`V2-8f`).
 *
 * f-1 only registers the plugin after chaos planning. The `_V`/`_vf` helpers
 * and `onFrameValidate` move here in f-3.
 */
export interface IntegritySealOptions {
  readonly seed: number;
  readonly tamper: TamperPolicy;
}

export function integritySealPlugin(
  _options: IntegritySealOptions,
): FeaturePlugin<IntegritySealOptions> {
  return { id: 'integrity-seal', runAfter: ['chaos-canopy'] };
}
