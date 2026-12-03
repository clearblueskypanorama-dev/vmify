/**
 * Emits the synchronous decoder for `PackedProgram`. The wire format mirrors
 * `pack/serialize.ts`; keep both in step when a function field is added.
 * The LZSS stage is only included when `compressed` is true (`BENCH_GATES.md` §3.1).
 *
 * `chaos` gates the `rq` table and the `x` field; `nodePool` gates the sealed
 * node flag. Both stay off for `fast` so its packed output keeps a minimal
 * decoder.
 */
export function emitUnpackDecoder(compressed: boolean, chaos = false, nodePool = false): string[] {
  const lines = ['  const _u = (s, key) => {', ...emitBase64Reader(), ...emitKeystream()];
  lines.push('    let src = Uint8Array.from(b);');
  if (compressed) lines.push(...emitLzssStage());
  lines.push(
    ...emitVarintReader(),
    ...emitStringReader(),
    ...emitConstantReader(),
    ...emitCodeReader(),
    ...emitBlockReader(),
    ...emitHandlerReader(),
    ...emitNodeReader(nodePool),
  );
  if (chaos) lines.push(...emitChaosReader());
  lines.push(...emitFunctionReader(chaos));
  lines.push(
    chaos
      ? '    const vr = rv(); if (vr !== 4) throw new RangeError("unsupported packed version");'
      : '    if (rv() !== 4) throw new RangeError("unsupported packed version");',
  );
  lines.push(
    '    const fc = rv(), fs = []; for (let i = 0; i < fc; i++) fs.push(rf()); return fs;',
    '  };',
  );
  return lines;
}

/** Base64 text to bytes, accumulating eight-bit groups from six-bit digits. */
function emitBase64Reader(): string[] {
  return [
    '    const b = []; let v = 0, nb = 0;',
    '    for (let i = 0; i < s.length; i++) {',
    '      const c = s.charCodeAt(i);',
    '      if (c === 61) break;',
    '      const d = c >= 65 && c <= 90 ? c - 65 : c >= 97 && c <= 122 ? c - 71 : c >= 48 && c <= 57 ? c + 4 : c === 43 ? 62 : 63;',
    '      v = ((v << 6) | d) & 0xffffff; nb += 6;',
    '      if (nb >= 8) { nb -= 8; b.push((v >> nb) & 255); }',
    '    }',
  ];
}

/** xorshift32 keystream; sealing and unsealing are the same XOR. */
function emitKeystream(): string[] {
  return [
    '    let st = (key >>> 0) || 1831565813;',
    '    for (let i = 0; i < b.length; i++) {',
    '      st ^= st << 13; st ^= st >>> 17; st ^= st << 5; st >>>= 0;',
    '      b[i] ^= st & 255;',
    '    }',
  ];
}

/** LZSS stage: one flag byte per eight tokens, 12-bit distance + 4-bit length. */
function emitLzssStage(): string[] {
  return [
    '    const o = []; let i = 0;',
    '    while (i < src.length) {',
    '      const f = src[i++];',
    '      for (let k = 0; k < 8 && i < src.length; k++) {',
    '        if (f & (1 << k)) o.push(src[i++]);',
    '        else {',
    '          const lo = src[i++], hi = src[i++];',
    '          const off = lo | ((hi >> 4) << 8), len = (hi & 15) + 3;',
    '          for (let j = 0; j < len; j++) o.push(o[o.length - off]);',
    '        }',
    '      }',
    '    }',
    '    src = Uint8Array.from(o);',
  ];
}

function emitVarintReader(): string[] {
  return [
    '    let p = 0;',
    '    const rv = () => {',
    '      let x = 0, sh = 0;',
    '      for (;;) {',
    '        const c = src[p++];',
    '        x |= (c & 127) << sh;',
    '        if (!(c & 128)) return x >>> 0;',
    '        sh += 7;',
    '      }',
    '    };',
  ];
}

function emitStringReader(): string[] {
  return [
    '    const rs = () => {',
    '      const n = rv(), a = [];',
    '      for (let i = 0; i < n; i++) a.push(String.fromCharCode(rv()));',
    '      return a.join("");',
    '    };',
  ];
}

function emitConstantReader(): string[] {
  return [
    '    const rc = () => {',
    '      const n = rv(), a = [];',
    '      for (let i = 0; i < n; i++) {',
    '        const t = src[p++];',
    '        if (t === 0) a.push(void 0);',
    '        else if (t === 1) a.push(null);',
    '        else if (t === 2) a.push(false);',
    '        else if (t === 3) a.push(true);',
    '        else if (t === 4) {',
    '          const d = new DataView(src.buffer, src.byteOffset + p, 8);',
    '          a.push(d.getFloat64(0, true));',
    '          p += 8;',
    '        } else if (t === 5) a.push(rs());',
    '        else if (t === 6) a.push(BigInt(rs()));',
    '        else a.push(new RegExp(rs(), rs()));',
    '      }',
    '      return a;',
    '    };',
  ];
}

function emitCodeReader(): string[] {
  return [
    '    const rcode = () => {',
    '      const n = rv(), a = new Uint16Array(n);',
    '      for (let i = 0; i < n; i++) a[i] = rv();',
    '      return a;',
    '    };',
  ];
}

function emitBlockReader(): string[] {
  return [
    '    const rb = () => {',
    '      const n = rv();',
    '      if (n === 0) return void 0;',
    '      const a = [];',
    '      for (let i = 0; i < n; i++) a.push([rv(), rv()]);',
    '      return a;',
    '    };',
  ];
}

function emitHandlerReader(): string[] {
  return [
    '    const rh = () => {',
    '      const n = rv();',
    '      if (n === 0) return void 0;',
    '      const a = [];',
    '      for (let i = 0; i < n; i++) {',
    '        const e = [rv(), rv(), rv(), rv() - 1];',
    '        const cn = rv();',
    '        if (cn) e.push(cn - 1);',
    '        a.push(e);',
    '      }',
    '      return a;',
    '    };',
  ];
}

function emitNodeReader(nodePool: boolean): string[] {
  const lines = [
    '    const rn = () => {',
    '      const o = { c: rcode(), k: rc() };',
    '      const b = rb(); if (b) o.b = b;',
    '      const h = rh(); if (h) o.h = h;',
    '      const f = src[p++];',
    '      if (f & 1) o.e = rv();',
    '      if (f & 2) { const yn = rv(), y = []; for (let i = 0; i < yn; i++) y.push(rv()); o.y = y; }',
    '      if (f & 4) o.d = rv();',
  ];
  if (nodePool) lines.push('      if (f & 8) o.l = 1;');
  lines.push('      return o;', '    };');
  return lines;
}

/** Chaos edge table: per edge, a list of `[engine, ticket, prog]` hops. */
function emitChaosReader(): string[] {
  return [
    '    const rq = () => {',
    '      const ec = rv(), a = [];',
    '      for (let i = 0; i < ec; i++) {',
    '        const hc = rv(), e = [];',
    '        for (let j = 0; j < hc; j++) {',
    '          const en = src[p++], tk = rv(), pn = rv();',
    '          const pg = new Uint8Array(pn);',
    '          for (let b = 0; b < pn; b++) pg[b] = src[p++];',
    '          e.push([en, tk, pg]);',
    '        }',
    '        a.push(e);',
    '      }',
    '      return a;',
    '    };',
  ];
}

/**
 * Function reader. Chaos adds the optional `x` edge table; everything else is
 * shared so the two modes cannot drift.
 */
function emitFunctionReader(chaos: boolean): string[] {
  const lines = [
    '    const rf = () => {',
    '      const s = rv(), pa = rv(), un = rv(), u = [];',
    '      for (let i = 0; i < un; i++) u.push(rv());',
    '      const fl = src[p++];',
    '      const o = { s, p: pa };',
    '      if (u.length) o.u = u;',
    '      if (fl & 8) o.e = rv();',
    '      if (fl & 4) {',
    '        const nn = rv(), ns = [];',
    '        for (let i = 0; i < nn; i++) ns.push(rn());',
    '        o.n = ns; o.c = ns[0].c; o.k = ns[0].k;',
    '        if (ns[0].b) o.b = ns[0].b;',
    '        if (ns[0].h) o.h = ns[0].h;',
    '      } else {',
    '        o.c = rcode(); o.k = rc();',
    '        const b = rb(); if (b) o.b = b;',
    '        const h = rh(); if (h) o.h = h;',
    '      }',
    '      if (fl & 1) o.a = 1;',
    '      if (fl & 2) o.w = 1;',
  ];
  if (chaos) lines.push('      if (fl & 16) o.x = rq();');
  lines.push('      return o;', '    };');
  return lines;
}
