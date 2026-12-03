import type { RuntimeFeatures } from '../features.js';

export interface NodeTransitionOptions {
  /** Statements that run before the frame adopts the target (slot remap, chaos slot file). */
  readonly before?: string;
  /** Statement appended after the transition, usually the `pc` update. */
  readonly tail?: string;
  /** Emit the archetype engine update. Default: true. */
  readonly setEngine?: boolean;
}

/**
 * Slot remap between two nodes with different `π_k`. Shared by `MESH_JUMP` and
 * cross-node catch transfer, which is why it lives next to the transition.
 */
export function slotRemapStatement(features: RuntimeFeatures): string {
  return features.needsSlotRemap
    ? 's = _mv(s, f.fn.n[f.nd].y, _nn.y, f.fn.s); f.sl = s;'
    : '';
}

/**
 * Emits the node switch shared by `MESH_JUMP`, `CHAOS_JUMP` and cross-node
 * catch transfer: acquire the target (unsealing on first spawn), remap slots,
 * swap the frame cursor, then release the previous node.
 *
 * The builder expects `_nd` (target node index) and `_nn` (target node) in
 * scope, and leaves the active code in `_nc`/`c`.
 */
export function emitNodeTransition(
  features: RuntimeFeatures,
  options: NodeTransitionOptions = {},
): string {
  const before = options.before === undefined || options.before === '' ? '' : `${options.before} `;
  const tail = options.tail === undefined || options.tail === '' ? '' : ` ${options.tail}`;
  const engine = options.setEngine === false ? '' : 'f.en = _nn.e | 0; ';

  if (!features.hasNodePool) {
    return `${before}f.nd = _nd; ${engine}f.c = _nn.c; f.k = _nn.k; c = _nn.c; k = _nn.k;${tail}`;
  }

  return (
    'const _pv = f.nd; ' +
    `${before}const _nc = _nd !== _pv ? _na(f.fid, _nd) : c; ` +
    `f.nd = _nd; ${engine}f.c = _nc; f.k = _nn.k; c = _nc; k = _nn.k; ` +
    `if (_nd !== _pv) _nr(f.fid, _pv);${tail}`
  );
}
