import {
  FLAG_ARROW,
  FLAG_ASYNC,
  FLAG_CHAOS,
  FLAG_ENGINE,
  FLAG_NODES,
  NODE_FLAG_DIGEST,
  NODE_FLAG_ENGINE,
  NODE_FLAG_PERMUTATION,
  NODE_FLAG_SEALED,
  TAG_BIGINT,
  TAG_BLINDED_STRING,
  TAG_BLINDED_STRING_WTF8,
  TAG_FALSE,
  TAG_NULL,
  TAG_NUMBER,
  TAG_STRING,
  TAG_TRUE,
  TAG_UNDEFINED,
  WIRE_VERSION,
} from '../../pack/wire.js';
import type { StringBlindingMode } from '../../pack/blind.js';

/**
 * Emits the synchronous decoder for `PackedProgram`. The wire format mirrors
 * `pack/serialize.ts`; the field and flag constants come from `pack/wire.ts`
 * (`docs/IR.md` §4.10) so the two readers cannot drift on bit assignments.
 * The LZSS stage is only included when `compressed` is true (`BENCH_GATES.md` §3.1).
 *
 * `chaos` gates the `rq` table and the `x` field; `nodePool` gates the sealed
 * node flag. Both stay off for `fast` so its packed output keeps a minimal
 * decoder.
 */
export function emitUnpackDecoder(
  compressed: boolean,
  chaos = false,
  nodePool = false,
  stringBlinding?: StringBlindingMode,
  perCall = false,
): string[] {
  const lines = ['  const _u = (s, key) => {', ...emitBase64Reader(), ...emitKeystream()];
  lines.push('    let src = Uint8Array.from(b);');
  if (compressed) lines.push(...emitLzssStage());
  lines.push(
    ...emitVarintReader(),
    ...emitStringReader(),
    ...emitConstantReader(stringBlinding, perCall),
    ...emitCodeReader(),
    ...emitBlockReader(),
    ...emitHandlerReader(),
    ...emitNodeReader(nodePool),
  );
  if (chaos) lines.push(...emitChaosReader());
  lines.push(...emitFunctionReader(chaos));
  lines.push(
    chaos
      ? `    const vr = rv(); if (vr !== ${WIRE_VERSION}) throw new RangeError("unsupported packed version");`
      : `    if (rv() !== ${WIRE_VERSION}) throw new RangeError("unsupported packed version");`,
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

function emitConstantReader(stringBlinding?: StringBlindingMode, perCall = false): string[] {
  const lines = [
    '    const rc = () => {',
    '      const n = rv(), a = [];',
    '      for (let i = 0; i < n; i++) {',
    '        const t = src[p++];',
    `        if (t === ${TAG_UNDEFINED}) a.push(void 0);`,
    `        else if (t === ${TAG_NULL}) a.push(null);`,
    `        else if (t === ${TAG_FALSE}) a.push(false);`,
    `        else if (t === ${TAG_TRUE}) a.push(true);`,
    `        else if (t === ${TAG_NUMBER}) {`,
    '          const d = new DataView(src.buffer, src.byteOffset + p, 8);',
    '          a.push(d.getFloat64(0, true));',
    '          p += 8;',
    `        } else if (t === ${TAG_STRING}) a.push(rs());`,
  ];
  if (stringBlinding !== undefined) {
    const tag = stringBlinding === 'utf16' ? TAG_BLINDED_STRING : TAG_BLINDED_STRING_WTF8;
    lines.push(
      `        else if (t === ${tag}) {`,
      '          const ms = (src[p] | (src[p + 1] << 8) | (src[p + 2] << 16) | (src[p + 3] << 24)) >>> 0; p += 4;',
    );
    if (perCall) {
      lines.push(
        '          const bl = rv();',
        '          const mb = new Uint8Array(bl);',
        '          for (let k = 0; k < bl; k++) mb[k] = src[p++];',
        '          a.push({ z: 1, m: ms, b: mb });',
      );
    } else {
      lines.push(
        '          const bl = rv(), bb = []; let st = ms || 0x6d2b79f5;',
        '          for (let k = 0; k < bl; k++) { st ^= st << 13; st ^= st >>> 17; st ^= st << 5; st >>>= 0; bb.push(src[p++] ^ (st & 255)); }',
      );
      if (stringBlinding === 'utf16') {
        lines.push(
          '          let s2 = "";',
          '          for (let k = 0; k + 1 < bb.length; k += 2) s2 += String.fromCharCode(bb[k] | (bb[k + 1] << 8));',
          '          a.push(s2);',
        );
      } else {
        lines.push(
          '          let s2 = "", bi = 0;',
          '          while (bi < bb.length) {',
          '            const f = bb[bi++];',
          '            if (f < 128) s2 += String.fromCharCode(f);',
          '            else if ((f & 224) === 192) s2 += String.fromCharCode(((f & 31) << 6) | (bb[bi++] & 63));',
          '            else s2 += String.fromCharCode(((f & 15) << 12) | ((bb[bi++] & 63) << 6) | (bb[bi++] & 63));',
          '          }',
          '          a.push(s2);',
        );
      }
    }
    lines.push('        }');
  }
  lines.push(
    `        else if (t === ${TAG_BIGINT}) a.push(BigInt(rs()));`,
    '        else a.push(new RegExp(rs(), rs()));',
    '      }',
    '      return a;',
    '    };',
  );
  return lines;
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
    `      if (f & ${NODE_FLAG_ENGINE}) o.e = rv();`,
    `      if (f & ${NODE_FLAG_PERMUTATION}) { const yn = rv(), y = []; for (let i = 0; i < yn; i++) y.push(rv()); o.y = y; }`,
    `      if (f & ${NODE_FLAG_DIGEST}) o.d = rv();`,
  ];
  if (nodePool) lines.push(`      if (f & ${NODE_FLAG_SEALED}) o.l = 1;`);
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
    `      if (fl & ${FLAG_ENGINE}) o.e = rv();`,
    `      if (fl & ${FLAG_NODES}) {`,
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
    `      if (fl & ${FLAG_ASYNC}) o.a = 1;`,
    `      if (fl & ${FLAG_ARROW}) o.w = 1;`,
  ];
  if (chaos) lines.push(`      if (fl & ${FLAG_CHAOS}) o.x = rq();`);
  lines.push('      return o;', '    };');
  return lines;
}
