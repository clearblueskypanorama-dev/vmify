import { emitChaosEdgeFoldLines } from '../../codec/runtime-helpers.js';

/**
 * Emits the standalone `NodePool` (`M2.4`): lazy spawn, `code-only` unseal,
 * pin counts and `pins === 0` LRU wipe. Mirrors `runtime/pool.ts`.
 *
 * `Map` methods are captured at IIFE init and invoked with `.call`, so patching
 * `Map.prototype` after load does not break pool bookkeeping.
 */
export function emitNodePoolSupport(
  maxResidentNodes: number,
  fnv = '_mx',
): string[] {
  return [
    '  const _PM = Map, _mg = Map.prototype.get, _ms = Map.prototype.set, _md = Map.prototype.delete, _mfe = Map.prototype.forEach;',
    `  const _NM = ${String(maxResidentNodes)};`,
    '  const _nu = (id, k) => {',
    '    const ns = _P[id].n, nd = ns[k];',
    '    if (!nd.l) return nd.c.slice();',
    '    let pd = 2166136261;',
    '    if (k === 0) {',
    ...emitChaosEdgeFoldLines('      ', 'pd', '_P[id].x', fnv),
    '    } else pd = ns[k - 1].d;',
    '    let st = _mx(_mx(pd, id), k) || 1831565813;',
    '    const o = new Uint16Array(nd.c.length);',
    '    for (let i = 0; i < nd.c.length; i++) { st ^= st << 13; st ^= st >>> 17; st ^= st << 5; st >>>= 0; o[i] = nd.c[i] ^ (st & 65535); }',
    '    return o;',
    '  };',
    '  const _np = new _PM();',
    '  const _nv = () => {',
    '    while (_np.size > _NM) {',
    '      let vk;',
    '      _mfe.call(_np, (e, k) => { if (vk === void 0 && e[1] === 0) vk = k; });',
    '      if (vk === void 0) return;',
    '      const v = _mg.call(_np, vk); v[0].fill(0); _md.call(_np, vk);',
    '    }',
    '  };',
    '  const _na = (id, k) => {',
    '    const key = id * 65536 + k, e = _mg.call(_np, key);',
    '    if (e !== void 0) { e[1]++; _md.call(_np, key); _ms.call(_np, key, e); _nv(); return e[0]; }',
    '    const code = _nu(id, k);',
    '    _ms.call(_np, key, [code, 1]);',
    '    _nv();',
    '    return code;',
    '  };',
    '  const _nr = (id, k) => { const key = id * 65536 + k, e = _mg.call(_np, key); if (e === void 0) return; if (e[1] > 0) e[1]--; _nv(); };',
    '  const _ne = (id, k) => {',
    '    const key = id * 65536 + k, e = _mg.call(_np, key);',
    '    if (e !== void 0) { _md.call(_np, key); _ms.call(_np, key, e); return e[0]; }',
    '    const code = _nu(id, k);',
    '    _ms.call(_np, key, [code, 1]);',
    '    return code;',
    '  };',
  ];
}
