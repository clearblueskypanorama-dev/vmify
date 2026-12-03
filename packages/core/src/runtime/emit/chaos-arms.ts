/**
 * Per-engine `_ch` branch bodies. Extracted so engine plugins own their emitted
 * JS without a shared switch that grows with every engine (`M3.2`).
 *
 * Each `emit*Arm` returns only the body; `emitChaosSupport` adds the
 * `if`/`else if` header and closing brace.
 */

export function emitMapQueuePrelude(): readonly string[] {
  return [
    '  const _cM = Map, _cF = Map.prototype.forEach, _cD = Map.prototype.delete, _cS = Map.prototype.set;',
  ];
}

export function emitBraidArm(): readonly string[] {
  return [
    '      const q = [(s0 >>> 24) & 255, (s0 >>> 16) & 255, (s0 >>> 8) & 255, s0 & 255];',
    '      for (let i = 0; i < pg.length; i++) {',
    '        const x = (pg[i] << 24) >> 24, g = x >= 0 ? x : ~x;',
    '        if (g + 1 < o.length) { const t = o[g]; o[g] = o[g + 1]; o[g + 1] = t; }',
    '        const u = g & 3, v = (g + 1) & 3;',
    '        q[u] = x >= 0 ? (3 * q[u] - 2 * q[v] + (g | 1)) & 255 : (171 * (q[u] + 2 * q[v] - (g | 1))) & 255;',
    '      }',
    '      return { s: o, o: (((q[0] << 24) | (q[1] << 16) | (q[2] << 8) | q[3]) >>> 0) };',
  ];
}

export function emitMapQueueArm(): readonly string[] {
  return [
    '      const q = new _cM(); for (let i = 0; i < o.length; i++) _cS.call(q, i, i);',
    '      const bc = pg.length < 2 ? 0 : pg[0] | (pg[1] << 8);',
    '      let h = 2166136261, w = 0, r = 0, st = 0;',
    '      _cF.call(q, (v, fk) => {',
    '        if (st >= bc || w >= o.length) return;',
    '        h = Math.imul((h ^ (((w << 16) | r) >>> 0)) >>> 0, 16777619) >>> 0;',
    '        const b = (pg[2 + (st >> 3)] >>> (st & 7)) & 1; st++; _cD.call(q, fk);',
    '        if (b) { o[w++] = s[fk]; r = 0; } else { _cS.call(q, fk, fk); r++; }',
    '      });',
    '      return { s: o, o: (h ^ s0) >>> 0 };',
  ];
}

export function emitPingPongArm(): readonly string[] {
  return [
    '      const g1 = function* (b, p) { for (let t = 0; t < (p.length >> 1); t++) { const i = p[2 * t], j = p[2 * t + 1]; if (i < b.length && j < b.length) { const v = b[i]; b[i] = b[j]; b[j] = v; } yield (((i << 8) | j) ^ t) >>> 0; } };',
    '      const g2 = function* () { let h = 2166136261; for (;;) { const m = yield h; if (m === void 0) return h; h = Math.imul((h ^ (m >>> 0)) >>> 0, 16777619) >>> 0; } };',
    '      const a = g1(o, pg), b = g2(); b.next(); let h = 2166136261;',
    '      for (let r = a.next(); !r.done; r = a.next()) h = b.next(r.value).value >>> 0;',
    '      return { s: o, o: (h ^ s0) >>> 0 };',
  ];
}

export function emitCombinatorSpineArm(): readonly string[] {
  return [
    '      const n = pg.length < 2 ? 0 : (pg[0] | (pg[1] << 8));',
    '      let h = 2166136261, pc = 2;',
    '      for (let t = 0; t < n && pc < pg.length; t++) {',
    '        const tag = pg[pc++]; let i = 0, j = 0;',
    '        if (tag < 4) i = pg[pc++] | 0;',
    '        if (tag === 2) j = pg[pc++] | 0;',
    '        h = Math.imul((h ^ ((((tag << 24) | (i << 16) | (j << 8) | (t & 255)) >>> 0))) >>> 0, 16777619) >>> 0;',
    '        if (tag === 0) { if (i + 1 < o.length) { const v = o[i]; o[i] = o[i + 1]; o[i + 1] = v; } }',
    '        else if (tag === 1) { if (i + 2 < o.length) { const v = o[i]; o[i] = o[i + 2]; o[i + 2] = v; } }',
    '        else if (tag === 2) { if (i < o.length && j < o.length) { const v = o[i]; o[i] = o[j]; o[j] = v; } }',
    '      }',
    '      return { s: o, o: (h ^ s0) >>> 0 };',
  ];
}
