import type { RuntimeFeatures } from '../features.js';
import type { AsyncHopPolicy, FiberPolicy, PerCallPolicy } from '../types.js';
import type { SynthesisOptions } from './synthesis.js';
import { emitNodeTransition, slotRemapStatement } from './transition.js';

export interface EngineCases {
  readonly id: number;
  readonly arms: readonly string[];
}

export interface FrameEmitOptions {
  /** Unified engine arms, used by `fast` and non-preset meshes. */
  readonly cases?: readonly string[];
  /** One entry per archetype engine present in the program. */
  readonly engines?: readonly EngineCases[];
  /** Async mesh handoff policy (`M4.2`); absent keeps jumps synchronous. */
  readonly hops?: AsyncHopPolicy;
  /** Sync fiber policy (`M4.3`); absent keeps the trampoline synchronous. */
  readonly fiber?: FiberPolicy;
  /** Per-call string decode policy (`M4.4`); absent decodes at load time. */
  readonly perCall?: PerCallPolicy;
}

/** Frame construction plus the threaded dispatch loop. */
export function emitFrame(features: RuntimeFeatures, options: FrameEmitOptions): string[] {
  const { hasAsync, hasMesh, hasHandlers, hasEngines, hasPermutation, needsSlotRemap, hasIntegrity } =
    features;
  const hops = options.hops;
  const fiber = options.fiber;
  const perCall = options.perCall;
  const hasNodePool = features.hasNodePool;
  const lines: string[] = [];

  if (needsSlotRemap) {
    lines.push(
      '  const _mv = (s, a, b, n) => { if (a === void 0 || b === void 0 || a === b) return s; const o = new Array(n); for (let i = 0; i < n; i++) o[b[i]] = s[a[i]]; return o; };',
    );
  }

  lines.push('  const _mf = (id, a, rd, tv, cells, ct, hm, cc) => {');
  lines.push('    const fn = _P[id], g = fn.n ? fn.n[0] : fn;');
  if (hasIntegrity) lines.push('    if (fn.n !== void 0 && _V[id] === 0) _vf(id);');
  if (hasNodePool) lines.push('    const _gc = fn.n !== void 0 ? _na(id, 0) : g.c;');
  lines.push('    const sl = new Array(fn.s).fill(void 0);');
  lines.push('    const cp = Math.min(a.length, fn.p);');
  if (hasPermutation) {
    lines.push('    const q = g.y;');
    lines.push('    for (let i = 0; i < cp; i++) sl[q ? q[i] : i] = a[i];');
    lines.push(
      '    if (cells && fn.u) for (let i = 0; i < Math.min(cells.length, fn.u.length); i++) { const u = fn.u[i]; sl[q ? q[u] : u] = cells[i]; }',
    );
  } else {
    lines.push('    for (let i = 0; i < cp; i++) sl[i] = a[i];');
    lines.push(
      '    if (cells && fn.u) for (let i = 0; i < Math.min(cells.length, fn.u.length); i++) sl[fn.u[i]] = cells[i];',
    );
  }
  const frameFields = `fn, sl, pc: 0, c: ${hasNodePool ? '_gc' : 'g.c'}, k: g.k, rd, tv, a, ao: void 0, ct, hm, cc: cc || null, sc: false${hasMesh ? ', nd: 0' : ''}${hasEngines ? ', en: g.e | 0' : ''}${hasNodePool ? ', fid: id' : ''}${hops === undefined ? '' : ', aw: 0, hc: 0, vn: 1'}${perCall === undefined ? '' : ', pk: 0, pl: void 0, pn: -1, ep: void 0'}`;
  if (perCall === undefined) {
    lines.push(`    return { ${frameFields} };`);
  } else {
    lines.push(`    const f = { ${frameFields} };`);
    lines.push('    if (_EP.n === 0) { _EP.i++; _EP.q = 0; _EP.l.length = 0; }');
    lines.push('    _EP.n++; _PS.calls++; _PS.refCount = _EP.n;');
    lines.push('    f.pk = _km(_EK, _EP.i, id, _EP.q++); f.ep = _EP;');
    lines.push('    return f;');
  }
  lines.push('  };');

  lines.push('  const _dr = (ctx, ex, pt) => {');
  lines.push('    const fs = ex.fs;');
  lines.push('    const enter = (id, a, rd, tv, cells, ct, hm, cc) => {');
  lines.push('      if (fs.length >= _D) throw new RangeError("Maximum call stack size exceeded");');
  lines.push('      const f = _mf(id, a, rd, tv, cells, ct, hm, cc); fs.push(f); return f;');
  lines.push('    };');
  lines.push('    let f = fs[fs.length - 1], c = f.c, k = f.k, s = f.sl, tv = f.tv, pc = f.pc;');
  if (fiber !== undefined) {
    lines.push('    let _fl = _fb;');
  }
  if (hasHandlers || hasAsync) {
    lines.push('    for (;;) {');
    lines.push('      try {');
    if (hasAsync) {
      lines.push('        if (pt !== void 0) { const e = pt.v; pt = void 0; throw e; }');
    }
  }
  lines.push('        for (;;) {');
  if (options.engines === undefined && fiber !== undefined) {
    lines.push('          _fl--;');
  }
  if (options.engines !== undefined) {
    lines.push('          const _z = f.en | 0, _f0 = f, _n0 = f.nd | 0;');
    options.engines.forEach((engine, index) => {
      const head = index === 0 ? 'if' : 'else if';
      lines.push(`          ${head} (_z === ${String(engine.id)}) {`);
      lines.push('            for (;;) {');
      if (fiber !== undefined) lines.push('              _fl--;');
      lines.push('              switch (c[pc]) {');
      for (const arm of engine.arms) lines.push(`                ${arm}`);
      lines.push('                default: throw new RangeError("Bad op " + c[pc]);');
      lines.push('              }');
      lines.push('              if (f !== _f0 || (f.nd | 0) !== _n0) break;');
      lines.push('            }');
      lines.push('          }');
    });
    lines.push('          else { throw new RangeError("Bad engine " + _z); }');
  } else {
    lines.push('          switch (c[pc]) {');
    for (const arm of options.cases ?? []) lines.push(`            ${arm}`);
    lines.push('            default: throw new RangeError("Bad op " + c[pc]);');
    lines.push('          }');
  }
  lines.push('        }');
  if (hasHandlers || hasAsync) {
    lines.push('      } catch (e) {');
    lines.push('        for (;;) {');
    if (hasHandlers) {
      if (hasMesh) {
        lines.push(
          '          const bid = _bi(f.fn, f.nd, pc), h = bid === void 0 ? void 0 : _ha(f.fn, f.nd, bid);',
        );
        const transfer = emitNodeTransition(features, {
          before: slotRemapStatement(features),
          setEngine: hasEngines,
        });
        lines.push(
          `          if (h !== void 0) { if (h[4] !== void 0) { const _nd = h[4], _nn = f.fn.n[_nd]; ${transfer} } if (h[3] >= 0) s[h[3]] = e; pc = h[2]; break; }`,
        );
      } else {
        lines.push(
          '          const bid = _bi(f.fn, pc), h = bid === void 0 ? void 0 : _ha(f.fn, bid);',
        );
        lines.push(
          '          if (h !== void 0) { if (h[3] >= 0) s[h[3]] = e; pc = h[2]; break; }',
        );
      }
    }
    lines.push('          fs.pop();');
    if (perCall !== undefined) lines.push('          _xl(f);');
    if (hasNodePool) lines.push('          _nr(f.fid, f.nd);');
    lines.push('          const ca = fs[fs.length - 1];');
    lines.push('          if (ca === void 0) {');
    if (hasAsync) {
      lines.push('            if (ex.cap !== null) { ex.cap.rj(e); return { k: 1 }; }');
    }
    lines.push('            throw e;');
    lines.push('          }');
    if (hasNodePool) lines.push('          if (ca.fn.n !== void 0) ca.c = _ne(ca.fid, ca.nd);');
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
export function emitAsyncSupport(
  features: RuntimeFeatures,
  hops?: AsyncHopPolicy,
  perCall?: PerCallPolicy,
): string[] {
  if (!features.hasAsync) return [];
  const pool = features.hasNodePool;
  const release = (expr: string): string => {
    const parts: string[] = [];
    if (pool) parts.push(`_re(${expr});`);
    if (perCall !== undefined) parts.push(`_xr(${expr});`);
    return parts.length === 0 ? '' : `${parts.join(' ')} `;
  };
  const hopBranch =
    hops === undefined
      ? ''
      : 'if (r.hk) { const _h = () => _hr(ctx, r); if (r.mc === 0 && typeof queueMicrotask === "function") queueMicrotask(_h); else Promise.resolve().then(_h); return; } ';
  if (!pool) {
    return [
      `  const _sr = (ctx, r) => { ${hopBranch}Promise.resolve(r.pr).then((v) => _ra(ctx, r, true, v), (e) => _ra(ctx, r, false, e)); };`,
      '  const _ra = (ctx, r, ok, v) => {',
      '    if (ok) { r.f.pc = r.rp; r.f.sl[r.dst] = v; } else { r.f.pc = r.ap; }',
      '    try { const o = ok ? _dr(ctx, { fs: r.fs, cap: r.cap }) : _dr(ctx, { fs: r.fs, cap: r.cap }, { v }); if (o.k === 2) _sr(ctx, o.r); }',
      `    catch (e) { ${release('r.fs')}r.cap.rj(e); }`,
      '  };',
      ...(hops === undefined
        ? []
        : [
            '  const _hr = (ctx, r) => {',
            '    try { const o = _dr(ctx, { fs: r.fs, cap: r.cap }); if (o.k === 2) _sr(ctx, o.r); }',
            `    catch (e) { ${release('r.fs')}r.cap.rj(e); }`,
            '  };',
          ]),
      '  const _sa = (ctx, id, a, cells, tv, hm) => {',
      '    let rs, rj; const p = new Promise((a1, a2) => { rs = a1; rj = a2; });',
      '    const cap = { p, rs, rj };',
      ...(perCall === undefined
        ? [
            '    try { const o = _dr(ctx, { fs: [_mf(id, a, -1, tv, cells, void 0, hm)], cap }); if (o.k === 2) _sr(ctx, o.r); }',
            '    catch (e) { rj(e); }',
          ]
        : [
            '    const ex = { fs: [_mf(id, a, -1, tv, cells, void 0, hm)], cap };',
            '    try { const o = _dr(ctx, ex); if (o.k === 2) _sr(ctx, o.r); }',
            `    catch (e) { ${release('ex.fs')}rj(e); }`,
          ]),
      '    return p;',
      '  };',
    ];
  }
  return [
    `  const _sr = (ctx, r) => { ${hopBranch}Promise.resolve(r.pr).then((v) => _ra(ctx, r, true, v), (e) => _ra(ctx, r, false, e)); };`,
    '  const _ra = (ctx, r, ok, v) => {',
    '    if (ok) { r.f.pc = r.rp; r.f.sl[r.dst] = v; } else { r.f.pc = r.ap; }',
    '    if (r.f.fn.n !== void 0) r.f.c = _ne(r.f.fid, r.f.nd);',
    '    try { const o = ok ? _dr(ctx, { fs: r.fs, cap: r.cap }) : _dr(ctx, { fs: r.fs, cap: r.cap }, { v }); if (o.k === 2) _sr(ctx, o.r); }',
    '    catch (e) { _re(r.fs); r.cap.rj(e); }',
    '  };',
    ...(hops === undefined
      ? []
      : [
          '  const _hr = (ctx, r) => {',
          '    if (r.f.fn.n !== void 0) r.f.c = _ne(r.f.fid, r.f.nd);',
          '    try { const o = _dr(ctx, { fs: r.fs, cap: r.cap }); if (o.k === 2) _sr(ctx, o.r); }',
          '    catch (e) { _re(r.fs); r.cap.rj(e); }',
          '  };',
        ]),
    '  const _sa = (ctx, id, a, cells, tv, hm) => {',
    '    let rs, rj; const p = new Promise((a1, a2) => { rs = a1; rj = a2; });',
    '    const cap = { p, rs, rj };',
    '    const ex = { fs: [_mf(id, a, -1, tv, cells, void 0, hm)], cap };',
    '    try { const o = _dr(ctx, ex); if (o.k === 2) _sr(ctx, o.r); }',
    '    catch (e) { _re(ex.fs); rj(e); }',
    '    return p;',
    '  };',
  ];
}

/** The value the host calls: `(fnId, args, thisValue, env?) => result`. */
export function emitEntryPoint(
  features: RuntimeFeatures,
  hops?: AsyncHopPolicy,
  fiber?: FiberPolicy,
  perCall?: PerCallPolicy,
  synthesis?: SynthesisOptions,
): string[] {
  const lines: string[] = [];
  const wrapped = fiber !== undefined || perCall !== undefined || synthesis !== undefined;
  lines.push(wrapped ? '  const _R = (id, a, tv, env) => {' : '  return (id, a, tv, env) => {');
  lines.push(`    const ctx = { env${hops === undefined ? '' : ', hop: _HOP'} };`);
  lines.push('    const args = a ? Array.from(a) : [];');
  if (features.hasAsync) {
    lines.push('    if (_P[id].a) return _sa(ctx, id, args, [], tv, void 0);');
  }
  const release = (expr: string): string => {
    const parts: string[] = [];
    if (features.hasNodePool) parts.push(`_re(${expr});`);
    if (perCall !== undefined) parts.push(`_xr(${expr});`);
    return parts.length === 0 ? '' : `${parts.join(' ')} `;
  };
  if (features.hasNodePool) {
    lines.push('    const ex = { fs: [_mf(id, args, -1, tv, [], void 0, void 0)], cap: null };');
    if (!wrapped) {
      lines.push('    try { return _dr(ctx, ex).v; } catch (e) { _re(ex.fs); throw e; }');
    } else {
      const stats = fiber === undefined ? '' : ' _R.f = ex.f;';
      lines.push(
        `    try { const o = _dr(ctx, ex);${stats} return o.v; } catch (e) { ${release('ex.fs')}throw e; }`,
      );
    }
  } else if (!wrapped) {
    lines.push('    return _dr(ctx, { fs: [_mf(id, args, -1, tv, [], void 0, void 0)], cap: null }).v;');
  } else {
    lines.push('    const ex = { fs: [_mf(id, args, -1, tv, [], void 0, void 0)], cap: null };');
    lines.push('    const o = _dr(ctx, ex);');
    if (fiber !== undefined) lines.push('    _R.f = ex.f;');
    lines.push('    return o.v;');
  }
  lines.push('  };');
  if (fiber !== undefined) {
    lines.push(
      '  _R.fiberStats = () => { const st = _R.f; return st ? { business: st.a, maintenance: st.m, decoy: st.d } : { business: 0, maintenance: 0, decoy: 0 }; };',
    );
  }
  if (perCall !== undefined) {
    lines.push(
      '  _R.perCallStats = () => ({ calls: _PS.calls, decodes: _PS.decodes, bytes: _PS.bytes, refCount: _EP.n, activeLuts: _EP.l.length, wipes: _PS.wipes });',
    );
  }
  if (synthesis !== undefined) {
    lines.push('  _R.synthesisMode = () => _sy.m;');
  }
  if (wrapped) lines.push('  return _R;');
  return lines;
}
