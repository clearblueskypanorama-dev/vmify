import type { ChaosEngineId } from '../types.js';

/**
 * Emits the standalone Chaos Canopy runners. This is the third copy of the
 * engine algorithms (compiler synthesis, `runVm`, emitted bundle); the fixed
 * vectors in `emitter-parity.test.ts` are what keep them in step.
 *
 * Only engines referenced by the program are emitted, so a `balanced` program
 * with engine 0 does not ship the `MapQueue` or generator code.
 */
export function emitChaosSupport(engines: readonly ChaosEngineId[]): string[] {
  const lines: string[] = [];
  if (engines.includes(1)) {
    lines.push(
      '  const _cM = Map, _cF = Map.prototype.forEach, _cD = Map.prototype.delete, _cS = Map.prototype.set;',
    );
  }
  lines.push('  const _ch = (en, s, tk, sa, pg) => {');
  lines.push('    const z = Math.imul(((sa ^ 42405) | 1) >>> 0, 2654435761) >>> 0;');
  lines.push('    const s0 = (tk ^ z) >>> 0;');
  lines.push(
    '    const o = s instanceof Int32Array ? new Int32Array(s) : s instanceof Float64Array ? new Float64Array(s) : s.slice();',
  );

  for (const engine of engines) {
    const head = engine === engines[0] ? 'if' : 'else if';
    if (engine === 0) {
      lines.push(`    ${head} (en === 0) {`);
      lines.push('      const q = [(s0 >>> 24) & 255, (s0 >>> 16) & 255, (s0 >>> 8) & 255, s0 & 255];');
      lines.push('      for (let i = 0; i < pg.length; i++) {');
      lines.push('        const x = (pg[i] << 24) >> 24, g = x >= 0 ? x : ~x;');
      lines.push(
        '        if (g + 1 < o.length) { const t = o[g]; o[g] = o[g + 1]; o[g + 1] = t; }',
      );
      lines.push('        const u = g & 3, v = (g + 1) & 3;');
      lines.push(
        '        q[u] = x >= 0 ? (3 * q[u] - 2 * q[v] + (g | 1)) & 255 : (171 * (q[u] + 2 * q[v] - (g | 1))) & 255;',
      );
      lines.push('      }');
      lines.push(
        '      return { s: o, o: (((q[0] << 24) | (q[1] << 16) | (q[2] << 8) | q[3]) >>> 0) };',
      );
      lines.push('    }');
    } else if (engine === 1) {
      lines.push(`    ${head} (en === 1) {`);
      lines.push('      const q = new _cM(); for (let i = 0; i < o.length; i++) _cS.call(q, i, i);');
      lines.push('      const bc = pg.length < 2 ? 0 : pg[0] | (pg[1] << 8);');
      lines.push('      let h = 2166136261, w = 0, r = 0;');
      lines.push('      for (let st = 0; st < bc && w < o.length; st++) {');
      lines.push(
        '        h = Math.imul((h ^ (((w << 16) | r) >>> 0)) >>> 0, 16777619) >>> 0;',
      );
      lines.push('        let fk = -1; _cF.call(q, (v, kk) => { if (fk < 0) fk = kk; });');
      lines.push('        if (fk < 0) break;');
      lines.push('        _cD.call(q, fk);');
      lines.push(
        '        if ((pg[2 + (st >> 3)] >>> (st & 7)) & 1) { o[w++] = s[fk]; r = 0; } else { _cS.call(q, fk, fk); r++; }',
      );
      lines.push('      }');
      lines.push('      return { s: o, o: (h ^ s0) >>> 0 };');
      lines.push('    }');
    } else {
      lines.push(`    ${head} (en === 2) {`);
      lines.push(
        '      const g1 = function* (b, p) { for (let t = 0; t < (p.length >> 1); t++) { const i = p[2 * t], j = p[2 * t + 1]; if (i < b.length && j < b.length) { const v = b[i]; b[i] = b[j]; b[j] = v; } yield (((i << 8) | j) ^ t) >>> 0; } };',
      );
      lines.push(
        '      const g2 = function* () { let h = 2166136261; for (;;) { const m = yield h; if (m === void 0) return h; h = Math.imul((h ^ (m >>> 0)) >>> 0, 16777619) >>> 0; } };',
      );
      lines.push('      const a = g1(o, pg), b = g2(); b.next(); let h = 2166136261;');
      lines.push(
        '      for (let r = a.next(); !r.done; r = a.next()) h = b.next(r.value).value >>> 0;',
      );
      lines.push('      return { s: o, o: (h ^ s0) >>> 0 };');
      lines.push('    }');
    }
  }

  lines.push('    throw new RangeError("Bad chaos engine " + en);');
  lines.push('  };');
  return lines;
}
