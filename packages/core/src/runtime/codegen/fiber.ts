import { deriveSubSeed } from '../../mutation/seed.js';
import { FIBER_RATIO_SCALE } from '../fiber.js';
import type { FiberPolicy } from '../types.js';

/**
 * Emits the M4.3 fiber scheduler as plain JS. `runtime/fiber.ts` is the
 * reference implementation; slice counts and accounting must match exactly.
 */
export function emitFiberSupport(policy: FiberPolicy): string[] {
  const seed = deriveSubSeed(policy.seed >>> 0, 'fiber');
  const ratioQ = Math.min(
    FIBER_RATIO_SCALE,
    Math.max(0, Math.round(policy.ratio * FIBER_RATIO_SCALE)),
  );
  return [
    `  const _fb = ${String(policy.budget)}, _fq = ${String(ratioQ)}, _fk = ${String(seed | 0)};`,
    '  const _fs = (ex, n) => {',
    '    const st = ex.f || (ex.f = { a: 0, m: 0, d: 0, n: 0, k: _fk, r: (_fk ^ 0x9e3779b9) | 0, s: new Int32Array(16) });',
    '    st.a += n;',
    '    const m = _fb >> 5 || 1;',
    '    let t = _fq === 0 ? st.d : Math.floor((st.a * _fq) / 65536);',
    '    let d = t - st.d; if (d < 0) d = 0; if (d > _fb) d = _fb;',
    '    let k = st.k;',
    '    for (let i = 0; i < m; i++) { k ^= k >>> 15; k = Math.imul(k, 0x2c1b3c6d); k ^= k >>> 12; st.s[(k >>> 0) & 15] ^= k; }',
    '    st.k = k;',
    '    let r = st.r;',
    '    for (let i = 0; i < d; i++) { r = (Math.imul(r, 1664525) + 1013904223) | 0; const j = (r >>> 28) & 15; st.s[j] = (st.s[j] + (r ^ (r >>> 13))) | 0; }',
    '    st.r = r; st.m += m; st.d += d; st.n += 1;',
    '    return _fb;',
    '  };',
  ];
}
