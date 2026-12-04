/**
 * Per-engine `_ch` branch bodies. Extracted so engine plugins own their emitted
 * JS without a shared switch that grows with every engine (`M3.2`).
 *
 * Each `emit*Arm` returns only the body; `emitChaosSupport` adds the
 * `if`/`else if` header and closing brace.
 */

import { fnv1aMixExpr } from '../../codec/runtime-helpers.js';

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
    `        h = ${fnv1aMixExpr('h', '((w << 16) | r)')};`,
    '        const b = (pg[2 + (st >> 3)] >>> (st & 7)) & 1; st++; _cD.call(q, fk);',
    '        if (b) { o[w++] = s[fk]; r = 0; } else { _cS.call(q, fk, fk); r++; }',
    '      });',
    '      return { s: o, o: (h ^ s0) >>> 0 };',
  ];
}

export function emitPingPongArm(): readonly string[] {
  return [
    '      const g1 = function* (b, p) { for (let t = 0; t < (p.length >> 1); t++) { const i = p[2 * t], j = p[2 * t + 1]; if (i < b.length && j < b.length) { const v = b[i]; b[i] = b[j]; b[j] = v; } yield (((i << 8) | j) ^ t) >>> 0; } };',
    `      const g2 = function* () { let h = 2166136261; for (;;) { const m = yield h; if (m === void 0) return h; h = ${fnv1aMixExpr('h', 'm')}; } };`,
    '      const a = g1(o, pg), b = g2(); b.next(); let h = 2166136261;',
    '      for (let r = a.next(); !r.done; r = a.next()) h = b.next(r.value).value >>> 0;',
    '      return { s: o, o: (h ^ s0) >>> 0 };',
  ];
}

export function emitCombinatorSpinePrelude(): readonly string[] {
  return ['  const _cH = new Int32Array(4096), _cP = new Int32Array(512);'];
}

export function emitCombinatorSpineArm(): readonly string[] {
  return [
    '      let hp = 0, sp = 0, pc = 2;',
    '      while (pc < pg.length) {',
    '        const t = pg[pc++];',
    '        if (t <= 5) { if (sp < 512) _cP[sp++] = -(t + 1); }',
    '        else if (t === 6 || t === 7) { if (pc + 2 > pg.length) break; const i = pg[pc++], j = pg[pc++]; if (sp < 512) _cP[sp++] = -(16 + (((t - 6) << 16) | (i << 8) | j)); }',
    '        else if (t === 8) { if (sp < 2 || hp >= 2048) break; const a = _cP[--sp], f = _cP[--sp], id = hp++; _cH[id << 1] = f; _cH[(id << 1) | 1] = a; _cP[sp++] = id; }',
    '        else break;',
    '      }',
    '      let h = 2166136261;',
    '      if (sp > 0) {',
    '        let cur = _cP[sp - 1], st = 0;',
    '        sp = 0;',
    '        const lim = Math.min(pg.length < 2 ? 0 : (pg[0] | (pg[1] << 8)), 4096);',
    '        while (st < lim) {',
    '          while (cur >= 0 && cur < hp && sp < 512) { _cP[sp++] = cur; cur = _cH[cur << 1]; }',
    '          if (cur === -6 || cur >= 0) break;',
    '          st++;',
    `          h = ${fnv1aMixExpr('h', '(((-cur) << 12) ^ st)')};`,
    '          if (cur === -1) { if (sp < 1) break; cur = _cH[(_cP[--sp] << 1) | 1]; }',
    '          else if (cur === -2) { if (sp < 2) break; const x = _cH[(_cP[sp - 1] << 1) | 1]; sp -= 2; cur = x; }',
    '          else if (cur === -3) { if (sp < 3 || hp + 2 > 2048) break; const f = _cH[(_cP[sp - 1] << 1) | 1], g = _cH[(_cP[sp - 2] << 1) | 1], r = _cP[sp - 3], x = _cH[(r << 1) | 1], n1 = hp++, n2 = hp++; _cH[n1 << 1] = f; _cH[(n1 << 1) | 1] = x; _cH[n2 << 1] = g; _cH[(n2 << 1) | 1] = x; _cH[r << 1] = n1; _cH[(r << 1) | 1] = n2; sp -= 3; cur = r; }',
    '          else if (cur === -4) { if (sp < 3 || hp + 1 > 2048) break; const f = _cH[(_cP[sp - 1] << 1) | 1], g = _cH[(_cP[sp - 2] << 1) | 1], r = _cP[sp - 3], x = _cH[(r << 1) | 1], n1 = hp++; _cH[n1 << 1] = g; _cH[(n1 << 1) | 1] = x; _cH[r << 1] = f; _cH[(r << 1) | 1] = n1; sp -= 3; cur = r; }',
    '          else if (cur === -5) { if (sp < 3 || hp + 1 > 2048) break; const f = _cH[(_cP[sp - 1] << 1) | 1], g = _cH[(_cP[sp - 2] << 1) | 1], r = _cP[sp - 3], x = _cH[(r << 1) | 1], n1 = hp++; _cH[n1 << 1] = f; _cH[(n1 << 1) | 1] = x; _cH[r << 1] = n1; _cH[(r << 1) | 1] = g; sp -= 3; cur = r; }',
    '          else if (cur <= -16) { if (sp < 1) break; const d = -cur - 16, op = d >>> 16, i = (d >>> 8) & 255, j = d & 255; if (op === 0 && i < o.length && j < o.length) { const v = o[i]; o[i] = o[j]; o[j] = v; } cur = _cH[(_cP[--sp] << 1) | 1]; }',
    '          else break;',
    '        }',
    '      }',
    '      return { s: o, o: (h ^ s0) >>> 0 };',
  ];
}
