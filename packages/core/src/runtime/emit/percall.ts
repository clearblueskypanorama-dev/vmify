import type { PerCallPolicy } from '../types.js';

/**
 * Emits the M4.4 per-call string decoder and epoch bookkeeping. The layout
 * mirrors `runtime/percall.ts`: masked byte records in `f.k`, a frame-local
 * LUT, and a ref-counted epoch that wipes every registered LUT at 0.
 */
export function emitPerCallSupport(policy: PerCallPolicy): string[] {
  const mode = policy.mode === 'utf16' ? 0 : 1;
  const decode =
    mode === 0
      ? [
          '    let o = "";',
          '    for (let i = 0; i + 1 < b.length; i += 2) o += String.fromCharCode(b[i] | (b[i + 1] << 8));',
          '    return o;',
        ]
      : [
          '    let o = "", i = 0;',
          '    while (i < b.length) {',
          '      const f = b[i++];',
          '      if (f < 128) o += String.fromCharCode(f);',
          '      else if ((f & 224) === 192) o += String.fromCharCode(((f & 31) << 6) | (b[i++] & 63));',
          '      else o += String.fromCharCode(((f & 15) << 12) | ((b[i++] & 63) << 6) | (b[i++] & 63));',
          '    }',
          '    return o;',
        ];
  return [
    `  const _EK = ${String(policy.epochKey >>> 0)};`,
    '  const _PS = { calls: 0, decodes: 0, bytes: 0, refCount: 0, activeLuts: 0, wipes: 0 };',
    '  const _EP = { i: 0, n: 0, q: 0, l: [] };',
    '  const _km = (a, b, c, d) => { let h = Math.imul((a ^ b) >>> 0, 16777619) >>> 0; h = Math.imul((h ^ c) >>> 0, 16777619) >>> 0; h = Math.imul((h ^ d) >>> 0, 16777619) >>> 0; return h; };',
    '  const _rv = (v) => {',
    '    const b = new Uint8Array(v.b.length); let st = (v.m >>> 0) || 0x6d2b79f5;',
    '    for (let i = 0; i < v.b.length; i++) { st ^= st << 13; st ^= st >>> 17; st ^= st << 5; st >>>= 0; b[i] = v.b[i] ^ (st & 255); }',
    ...decode,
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
    '  const _xr = (fs) => { while (fs.length > 0) _xl(fs.pop()); };',
  ];
}
