import type { PerCallPolicy } from '../types.js';
import {
  emitStringDecodeLines,
  emitXorKeystreamLines,
} from '../../codec/runtime-helpers.js';

/**
 * Emits the M4.4 per-call string decoder and epoch bookkeeping. The layout
 * mirrors `runtime/percall.ts`: masked byte records in `f.k`, a frame-local
 * LUT, and a ref-counted epoch that wipes every registered LUT at 0.
 */
export function emitPerCallSupport(policy: PerCallPolicy, fnv = '_mx'): string[] {
  return [
    `  const _EK = ${String(policy.epochKey >>> 0)};`,
    '  const _PS = { calls: 0, decodes: 0, bytes: 0, refCount: 0, activeLuts: 0, wipes: 0 };',
    '  const _EP = { i: 0, n: 0, q: 0, l: [] };',
    `  const _km = (a, b, c, d) => ${fnv}(${fnv}(${fnv}(a, b), c), d);`,
    '  const _rv = (v) => {',
    '    const b = Uint8Array.from(v.b);',
    ...emitXorKeystreamLines('    ', 'b', 'v.m', '0x6d2b79f5'),
    ...emitStringDecodeLines('    ', 'b', policy.mode, 'o', 'i'),
    '  };',
    '  const _ck = (f, i) => {',
    '    const v = f.k[i];',
    '    if (v === null || typeof v !== "object" || v.z !== 1) return v;',
    '    let l = f.pl;',
    '    if (l === void 0 || f.pn !== f.nd) {',
    '      if (l !== void 0) { l.fill(0); const x = _EP.l.indexOf(l); if (x >= 0) _EP.l.splice(x, 1); }',
    '      l = f.pl = new Array(f.k.length).fill(void 0); f.pn = f.nd;',
    '      _EP.l.push(l); _PS.activeLuts = _EP.l.length;',
    '    }',
    '    let s = l[i];',
    '    if (s === void 0) { s = _rv(v); l[i] = s; _PS.decodes++; _PS.bytes += v.b.length + s.length * 2; }',
    '    return s;',
    '  };',
    '  const _xl = (f) => {',
    '    if (f.pl !== void 0) { f.pl.fill(0); const x = _EP.l.indexOf(f.pl); if (x >= 0) _EP.l.splice(x, 1); f.pl = void 0; _PS.activeLuts = _EP.l.length; }',
    '    if (f.ep === void 0) return;',
    '    f.ep = void 0; _EP.n--; _PS.refCount = _EP.n;',
    '    if (_EP.n === 0) { for (let i = 0; i < _EP.l.length; i++) _EP.l[i].fill(0); _EP.l.length = 0; _PS.activeLuts = 0; _PS.wipes++; }',
    '  };',
  ];
}
