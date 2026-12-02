import type { RuntimeFeatures } from '../features.js';

/** Frame construction plus the threaded dispatch loop. */
export function emitFrame(features: RuntimeFeatures, cases: readonly string[]): string[] {
  const { hasAsync, hasMesh, hasHandlers } = features;
  const lines: string[] = [];

  lines.push('  const _mf = (id, a, rd, tv, cells, ct, hm, cc) => {');
  lines.push('    const fn = _P[id], g = fn.n ? fn.n[0] : fn;');
  lines.push('    const sl = new Array(fn.s).fill(void 0);');
  lines.push('    const cp = Math.min(a.length, fn.p);');
  lines.push('    for (let i = 0; i < cp; i++) sl[i] = a[i];');
  lines.push('    if (cells && fn.u) for (let i = 0; i < Math.min(cells.length, fn.u.length); i++) sl[fn.u[i]] = cells[i];');
  lines.push(
    `    return { fn, sl, pc: 0, c: g.c, k: g.k, rd, tv, a, ao: void 0, ct, hm, cc: cc || null, sc: false${hasMesh ? ', nd: 0' : ''} };`,
  );
  lines.push('  };');
  lines.push('  const _dr = (ctx, ex, pt) => {');
  lines.push('    const fs = ex.fs;');
  lines.push('    const enter = (id, a, rd, tv, cells, ct, hm, cc) => {');
  lines.push('      if (fs.length >= _D) throw new RangeError("Maximum call stack size exceeded");');
  lines.push('      const f = _mf(id, a, rd, tv, cells, ct, hm, cc); fs.push(f); return f;');
  lines.push('    };');
  lines.push('    let f = fs[fs.length - 1], c = f.c, k = f.k, s = f.sl, tv = f.tv, pc = f.pc;');
  if (hasHandlers || hasAsync) {
    lines.push('    for (;;) {');
    lines.push('      try {');
    if (hasAsync) {
      lines.push('        if (pt !== void 0) { const e = pt.v; pt = void 0; throw e; }');
    }
  }
  lines.push('        for (;;) {');
  lines.push('          switch (c[pc]) {');
  for (const arm of cases) {
    lines.push(`            ${arm}`);
  }
  lines.push('            default: throw new RangeError("Bad op " + c[pc]);');
  lines.push('          }');
  lines.push('        }');
  if (hasHandlers || hasAsync) {
    lines.push('      } catch (e) {');
    lines.push('        for (;;) {');
    if (hasHandlers) {
      if (hasMesh) {
        lines.push('          const bid = _bi(f.fn, f.nd, pc), h = bid === void 0 ? void 0 : _ha(f.fn, f.nd, bid);');
        lines.push('          if (h !== void 0) { if (h[3] >= 0) s[h[3]] = e; if (h[4] !== void 0) { const nd = h[4], nn = f.fn.n[nd]; f.nd = nd; f.c = nn.c; f.k = nn.k; c = nn.c; k = nn.k; } pc = h[2]; break; }');
      } else {
        lines.push('          const bid = _bi(f.fn, pc), h = bid === void 0 ? void 0 : _ha(f.fn, bid);');
        lines.push('          if (h !== void 0) { if (h[3] >= 0) s[h[3]] = e; pc = h[2]; break; }');
      }
    }
    lines.push('          fs.pop();');
    lines.push('          const ca = fs[fs.length - 1];');
    lines.push('          if (ca === void 0) {');
    if (hasAsync) {
      lines.push('            if (ex.cap !== null) { ex.cap.rj(e); return { k: 1 }; }');
    }
    lines.push('            throw e;');
    lines.push('          }');
    lines.push(
      '          f = ca; c = ca.c; k = ca.k; s = ca.sl; tv = ca.tv; pc = ca.pc > 0 ? ca.pc - 1 : 0;',
    );
    lines.push('        }');
    lines.push('      }');
    lines.push('    }');
  }
  lines.push('  };');

  return lines;
}

/** Resume plumbing for async calls: settle, store the result, re-enter. */
export function emitAsyncSupport(features: RuntimeFeatures): string[] {
  if (!features.hasAsync) return [];
  return [
    '  const _sr = (ctx, r) => { Promise.resolve(r.pr).then((v) => _ra(ctx, r, true, v), (e) => _ra(ctx, r, false, e)); };',
    '  const _ra = (ctx, r, ok, v) => {',
    '    if (ok) { r.f.pc = r.rp; r.f.sl[r.dst] = v; } else { r.f.pc = r.ap; }',
    '    try { const o = ok ? _dr(ctx, { fs: r.fs, cap: r.cap }) : _dr(ctx, { fs: r.fs, cap: r.cap }, { v }); if (o.k === 2) _sr(ctx, o.r); }',
    '    catch (e) { r.cap.rj(e); }',
    '  };',
    '  const _sa = (ctx, id, a, cells, tv, hm) => {',
    '    let rs, rj; const p = new Promise((a1, a2) => { rs = a1; rj = a2; });',
    '    const cap = { p, rs, rj };',
    '    try { const o = _dr(ctx, { fs: [_mf(id, a, -1, tv, cells, void 0, hm)], cap }); if (o.k === 2) _sr(ctx, o.r); }',
    '    catch (e) { rj(e); }',
    '    return p;',
    '  };',
  ];
}

/** The value the host calls: `(fnId, args, thisValue, env?) => result`. */
export function emitEntryPoint(features: RuntimeFeatures): string[] {
  const lines: string[] = [];
  lines.push('  return (id, a, tv, env) => {');
  lines.push('    const ctx = { env };');
  lines.push('    const args = a ? Array.from(a) : [];');
  if (features.hasAsync) {
    lines.push('    if (_P[id].a) return _sa(ctx, id, args, [], tv, void 0);');
  }
  lines.push('    return _dr(ctx, { fs: [_mf(id, args, -1, tv, [], void 0, void 0)], cap: null }).v;');
  lines.push('  };');
  return lines;
}
