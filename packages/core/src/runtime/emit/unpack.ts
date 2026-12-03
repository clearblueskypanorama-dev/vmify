/**
 * Emits the synchronous decoder for `PackedProgram`. The wire format mirrors
 * `pack/serialize.ts`; keep both in step when a function field is added.
 * The LZSS loop is only included when `compressed` is true (`BENCH_GATES.md` §3.1).
 *
 * `chaos` gates the `rq` table; `nodePool` gates the sealed-node flag parse.
 * Both stay off for `fast` so its packed output keeps a minimal decoder.
 */
export function emitUnpackDecoder(compressed: boolean, chaos = false, nodePool = false): string[] {
  const sealed = nodePool ? ' if (f & 8) o.l = 1;' : '';
  const lines = [
    '  const _u = (s, key) => {',
    '    const b = []; let v = 0, nb = 0;',
    "    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c === 61) break; const d = c >= 65 && c <= 90 ? c - 65 : c >= 97 && c <= 122 ? c - 71 : c >= 48 && c <= 57 ? c + 4 : c === 43 ? 62 : 63; v = ((v << 6) | d) & 0xffffff; nb += 6; if (nb >= 8) { nb -= 8; b.push((v >> nb) & 255); } }",
    '    let st = (key >>> 0) || 1831565813;',
    '    for (let i = 0; i < b.length; i++) { st ^= st << 13; st ^= st >>> 17; st ^= st << 5; st >>>= 0; b[i] ^= st & 255; }',
    '    let src = Uint8Array.from(b);',
  ];
  if (compressed) {
    lines.push(
      '    const o = []; let i = 0;',
      '    while (i < src.length) { const f = src[i++]; for (let k = 0; k < 8 && i < src.length; k++) { if (f & (1 << k)) o.push(src[i++]); else { const lo = src[i++], hi = src[i++]; const off = lo | ((hi >> 4) << 8), len = (hi & 15) + 3; for (let j = 0; j < len; j++) o.push(o[o.length - off]); } } }',
      '    src = Uint8Array.from(o);',
    );
  }
  lines.push(
    '    let p = 0;',
    '    const rv = () => { let x = 0, sh = 0; for (;;) { const c = src[p++]; x |= (c & 127) << sh; if (!(c & 128)) return x >>> 0; sh += 7; } };',
    '    const rs = () => { const n = rv(), a = []; for (let i = 0; i < n; i++) a.push(String.fromCharCode(rv())); return a.join(""); };',
    '    const rc = () => { const n = rv(), a = []; for (let i = 0; i < n; i++) { const t = src[p++]; if (t === 0) a.push(void 0); else if (t === 1) a.push(null); else if (t === 2) a.push(false); else if (t === 3) a.push(true); else if (t === 4) { const d = new DataView(src.buffer, src.byteOffset + p, 8); a.push(d.getFloat64(0, true)); p += 8; } else if (t === 5) a.push(rs()); else if (t === 6) a.push(BigInt(rs())); else a.push(new RegExp(rs(), rs())); } return a; };',
    '    const rcode = () => { const n = rv(), a = new Uint16Array(n); for (let i = 0; i < n; i++) a[i] = rv(); return a; };',
    '    const rb = () => { const n = rv(); if (n === 0) return void 0; const a = []; for (let i = 0; i < n; i++) a.push([rv(), rv()]); return a; };',
    '    const rh = () => { const n = rv(); if (n === 0) return void 0; const a = []; for (let i = 0; i < n; i++) { const e = [rv(), rv(), rv(), rv() - 1]; const cn = rv(); if (cn) e.push(cn - 1); a.push(e); } return a; };',
    '    const rn = () => { const o = { c: rcode(), k: rc() }; const b = rb(); if (b) o.b = b; const h = rh(); if (h) o.h = h; const f = src[p++]; if (f & 1) o.e = rv(); if (f & 2) { const yn = rv(), y = []; for (let i = 0; i < yn; i++) y.push(rv()); o.y = y; } if (f & 4) o.d = rv();' + sealed + ' return o; };',
  );
  if (chaos) {
    lines.push(
      '    const rq = () => { const ec = rv(), a = []; for (let i = 0; i < ec; i++) { const hc = rv(), e = []; for (let j = 0; j < hc; j++) { const en = src[p++], tk = rv(), pn = rv(); const pg = new Uint8Array(pn); for (let b = 0; b < pn; b++) pg[b] = src[p++]; e.push([en, tk, pg]); } a.push(e); } return a; };',
      '    const rf = () => { const s = rv(), pa = rv(), un = rv(), u = []; for (let i = 0; i < un; i++) u.push(rv()); const fl = src[p++]; const o = { s, p: pa }; if (u.length) o.u = u; if (fl & 8) o.e = rv(); if (fl & 4) { const nn = rv(), ns = []; for (let i = 0; i < nn; i++) ns.push(rn()); o.n = ns; o.c = ns[0].c; o.k = ns[0].k; if (ns[0].b) o.b = ns[0].b; if (ns[0].h) o.h = ns[0].h; } else { o.c = rcode(); o.k = rc(); const b = rb(); if (b) o.b = b; const h = rh(); if (h) o.h = h; } if (fl & 1) o.a = 1; if (fl & 2) o.w = 1; if (fl & 16) o.x = rq(); return o; };',
      '    const vr = rv(); if (vr !== 4) throw new RangeError("unsupported packed version");',
    );
  } else {
    lines.push(
      '    const rf = () => { const s = rv(), pa = rv(), un = rv(), u = []; for (let i = 0; i < un; i++) u.push(rv()); const fl = src[p++]; const o = { s, p: pa }; if (u.length) o.u = u; if (fl & 8) o.e = rv(); if (fl & 4) { const nn = rv(), ns = []; for (let i = 0; i < nn; i++) ns.push(rn()); o.n = ns; o.c = ns[0].c; o.k = ns[0].k; if (ns[0].b) o.b = ns[0].b; if (ns[0].h) o.h = ns[0].h; } else { o.c = rcode(); o.k = rc(); const b = rb(); if (b) o.b = b; const h = rh(); if (h) o.h = h; } if (fl & 1) o.a = 1; if (fl & 2) o.w = 1; return o; };',
      '    if (rv() !== 4) throw new RangeError("unsupported packed version");',
    );
  }
  lines.push(
    '    const fc = rv(), fs = []; for (let i = 0; i < fc; i++) fs.push(rf()); return fs;',
    '  };',
  );
  return lines;
}
