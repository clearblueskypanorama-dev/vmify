import { wrapInt32Mba } from '../../arch/register/mba.js';
import type { FeaturePlugin } from '../../pipeline/types.js';

/**
 * Vertical owner of seeded linear MBA handler variants (`V2-8f`).
 *
 * The plugin wraps the canonical Int32 emitter through `wrapInt32Binary`;
 * runtime-synthesis composes outside it when it is also enabled.
 */
export interface HandlerMbaOptions {
  readonly seed: number;
}

export function handlerMbaPlugin(
  options: HandlerMbaOptions,
): FeaturePlugin<HandlerMbaOptions> {
  return {
    id: 'handler-mba',
    createRuntimeHooks() {
      return {
        wrapInt32Binary(next) {
          return wrapInt32Mba(next, options.seed);
        },
      };
    },
  };
}
