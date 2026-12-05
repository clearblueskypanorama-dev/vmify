import type { FeaturePlugin } from '../../pipeline/types.js';

/**
 * Vertical owner of seeded linear MBA handler variants (`V2-8f`).
 *
 * f-1 only fixes the plugin identity. The `wrapInt32Binary` interceptor moves
 * here in f-4.
 */
export interface HandlerMbaOptions {
  readonly seed: number;
}

export function handlerMbaPlugin(_options: HandlerMbaOptions): FeaturePlugin<HandlerMbaOptions> {
  return { id: 'handler-mba' };
}
