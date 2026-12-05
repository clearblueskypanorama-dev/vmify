import type { FeaturePlugin } from '../../pipeline/types.js';

/**
 * Vertical owner of Lv.2 `new Function` handler synthesis (`V2-8f`).
 *
 * f-1 only registers the plugin after `handler-mba`. The `_sy` support helper
 * and outer `wrapInt32Binary` interceptor move here in f-4.
 */
export interface RuntimeSynthesisOptions {
  readonly seed: number;
}

export function runtimeSynthesisPlugin(
  _options: RuntimeSynthesisOptions,
): FeaturePlugin<RuntimeSynthesisOptions> {
  return { id: 'runtime-synthesis', runAfter: ['handler-mba'] };
}
