import type { RuntimeFeatures } from '../features.js';

/**
 * Runtime helpers the dispatcher calls. Each group is emitted only when the
 * program can reach it, in a fixed order so generated output stays stable.
 */
export function emitPrelude(
  features: RuntimeFeatures,
  envBridge = false,
  perCall = false,
): string[] {
  const lines: string[] = [];
  const {
    hasAsync,
    hasMesh,
    hasHandlers,
    needsClass,
    needsClosures,
    needsArgs,
    needsSpread,
    needsArrayRest,
    needsObjRest,
    needsNumeric,
    needsGlobals,
    needsTdz,
  } = features;

  if (needsTdz) lines.push('  const _T = Symbol();');

  if (needsClosures) {
    lines.push('  const _M = new WeakMap();');
    lines.push('  const _gm = (v) => (typeof v === "function" ? _M.get(v) : void 0);');
    lines.push('  const _cc = (ctx, id, cells, tv, hm) => {');
    lines.push('    const m = { id, cells, tv, hm, ctx };');
    lines.push('    const f = function (...a) {');
    lines.push('      if (new.target !== void 0) throw new TypeError("constructing virtualized functions is not supported yet");');
    lines.push('      const fn = _P[m.id];');
    lines.push('      const ct = fn.w ? m.tv : this;');
    if (hasAsync) {
      lines.push('      if (fn.a) return _sa(m.ctx, m.id, a, m.cells, ct, m.hm);');
    }
    if (features.hasNodePool) {
      lines.push('      const ex = { fs: [_mf(m.id, a, -1, ct, m.cells, void 0, m.hm)], cap: null };');
      lines.push(
        `      try { return _dr(m.ctx, ex).v; } catch (e) { _re(ex.fs);${perCall ? ' _xr(ex.fs);' : ''} throw e; }`,
      );
    } else {
      lines.push('      const o = _dr(m.ctx, { fs: [_mf(m.id, a, -1, ct, m.cells, void 0, m.hm)], cap: null });');
      lines.push('      return o.v;');
    }
    lines.push('    };');
    lines.push('    _M.set(f, m);');
    lines.push('    return f;');
    lines.push('  };');
  }

  if (needsClass) {
    lines.push('  const _VC = new WeakSet();');
    lines.push('  const _ic = (v) => typeof v === "object" && v !== null && _VC.has(v);');
    lines.push('  class _Cls {');
    lines.push('    constructor(ctor, name, parent = null) {');
    lines.push('      this.ctor = ctor; this.name = name; this.parent = parent;');
    lines.push('      _VC.add(this);');
    lines.push('      const p = {};');
    lines.push('      if (parent !== null) Object.setPrototypeOf(p, parent.prototype);');
    lines.push('      Object.defineProperty(p, "constructor", { value: this, writable: true, enumerable: false, configurable: true });');
    lines.push('      this.prototype = p;');
    lines.push('      if (parent !== null) Object.setPrototypeOf(this, parent);');
    lines.push('    }');
    lines.push('  }');
    lines.push('  const _sb = (hm) => {');
    lines.push('    if (hm == null) throw new TypeError("\'super\' keyword unexpected here");');
    lines.push('    const b = Object.getPrototypeOf(hm);');
    lines.push('    return _ic(hm) && b === _Cls.prototype ? Function.prototype : b;');
    lines.push('  };');
  }

  if (needsArgs) {
    lines.push('  const _ca = (a) => {');
    lines.push('    const r = {};');
    lines.push('    for (let i = 0; i < a.length; i++) Object.defineProperty(r, String(i), { value: a[i], writable: true, enumerable: true, configurable: true });');
    lines.push('    Object.defineProperty(r, "length", { value: a.length, writable: true, enumerable: false, configurable: true });');
    lines.push('    Object.defineProperty(r, Symbol.iterator, { value: Array.prototype.values, writable: true, enumerable: false, configurable: true });');
    lines.push('    const ps = () => { throw new TypeError("\'caller\', \'callee\', and \'arguments\' properties may not be accessed on strict mode functions"); };');
    lines.push('    Object.defineProperty(r, "callee", { get: ps, set: ps, enumerable: false, configurable: false });');
    lines.push('    return r;');
    lines.push('  };');
  }

  if (needsSpread) {
    lines.push('  const _cp = (t, s) => {');
    lines.push('    if (s == null) return;');
    lines.push('    const f = Object(s);');
    lines.push('    for (const k of Reflect.ownKeys(f)) {');
    lines.push('      const d = Object.getOwnPropertyDescriptor(f, k);');
    lines.push('      if (d && d.enumerable) Object.defineProperty(t, k, { value: f[k], writable: true, enumerable: true, configurable: true });');
    lines.push('    }');
    lines.push('  };');
  }

  if (needsArrayRest) {
    lines.push('  const _ar = (s, st) => {');
    lines.push('    if (s == null) throw new TypeError("Cannot destructure null or undefined");');
    lines.push('    const rl = s.length, len = typeof rl === "number" ? Math.max(0, Math.floor(rl)) : 0, o = [];');
    lines.push('    for (let i = st; i < len; i++) o.push(s[i]);');
    lines.push('    return o;');
    lines.push('  };');
  }

  if (needsObjRest) {
    lines.push('  const _or = (s, ex) => {');
    lines.push('    if (s == null) throw new TypeError("Cannot destructure null or undefined");');
    lines.push('    const set = new Set();');
    lines.push('    for (const k of ex) set.add(typeof k === "symbol" ? k : String(k));');
    lines.push('    const o = {}, b = Object(s);');
    lines.push('    for (const k of Reflect.ownKeys(b)) {');
    lines.push('      if (set.has(k)) continue;');
    lines.push('      const d = Object.getOwnPropertyDescriptor(b, k);');
    lines.push('      if (d && d.enumerable) o[k] = b[k];');
    lines.push('    }');
    lines.push('    return o;');
    lines.push('  };');
  }

  if (needsNumeric) {
    lines.push('  const _tp = (v) => {');
    lines.push('    if (v === null || (typeof v !== "object" && typeof v !== "function")) return v;');
    lines.push('    const ex = v[Symbol.toPrimitive];');
    lines.push('    if (typeof ex === "function") { const r = ex.call(v, "number"); if (r === null || (typeof r !== "object" && typeof r !== "function")) return r; throw new TypeError("Cannot convert object to primitive value"); }');
    lines.push('    for (const n of ["valueOf", "toString"]) { const m = v[n]; if (typeof m === "function") { const r = m.call(v); if (r === null || (typeof r !== "object" && typeof r !== "function")) return r; } }');
    lines.push('    throw new TypeError("Cannot convert object to primitive value");');
    lines.push('  };');
    lines.push('  const _tn = (v) => { const p = _tp(v); return typeof p === "bigint" ? p : Number(p); };');
    lines.push('  const _sn = (v, d) => { const n = _tn(v); return typeof n === "bigint" ? n + BigInt(d) : n + d; };');
  }

  if (needsGlobals) {
    lines.push('  const _has = Object.prototype.hasOwnProperty;');
    lines.push('  const _lg = (ctx, n) => {');
    lines.push('    if (ctx.env && _has.call(ctx.env, n)) return ctx.env[n];');
    lines.push('    if (!(n in globalThis)) throw new ReferenceError(n + " is not defined");');
    lines.push('    return globalThis[n];');
    lines.push('  };');
    lines.push('  const _sg = (ctx, n, v, st) => {');
    lines.push(
      envBridge
        ? '    if (ctx.env && _has.call(ctx.env, n)) { if (!Reflect.set(ctx.env, n, v)) throw new TypeError("Assignment to constant variable."); return; }'
        : '    if (ctx.env && _has.call(ctx.env, n)) { if (!Reflect.set(ctx.env, n, v) && st) throw new TypeError("Cannot assign to read only property"); return; }',
    );
    lines.push('    if (!(n in globalThis)) { if (st) throw new ReferenceError(n + " is not defined"); Reflect.defineProperty(globalThis, n, { value: v, writable: true, enumerable: true, configurable: true }); }');
    lines.push('    else if (!Reflect.set(globalThis, n, v) && st) throw new TypeError("Cannot assign to read only property");');
    lines.push('  };');
    lines.push('  const _tg = (ctx, n) => {');
    lines.push('    if (ctx.env && _has.call(ctx.env, n)) return typeof ctx.env[n];');
    lines.push('    return n in globalThis ? typeof globalThis[n] : "undefined";');
    lines.push('  };');
  }

  if (hasHandlers) {
    if (hasMesh) {
      lines.push('  const _bi = (fn, nd, pc) => {');
      lines.push('    const nn = fn.n && fn.n[nd], bs = nn ? nn.b : fn.b; if (!bs || !bs.length) return void 0;');
    } else {
      lines.push('  const _bi = (fn, pc) => {');
      lines.push('    const bs = fn.b; if (!bs || !bs.length) return void 0;');
    }
    lines.push('    let lo = 0, hi = bs.length - 1, f = void 0;');
    lines.push('    while (lo <= hi) { const m = (lo + hi) >> 1; if (bs[m][1] <= pc) { f = bs[m][0]; lo = m + 1; } else hi = m - 1; }');
    lines.push('    return f;');
    lines.push('  };');
    if (hasMesh) {
      lines.push('  const _ha = (fn, nd, bid) => {');
      lines.push('    const nn = fn.n && fn.n[nd], hs = nn ? nn.h : fn.h; if (!hs) return void 0;');
    } else {
      lines.push('  const _ha = (fn, bid) => {');
      lines.push('    const hs = fn.h; if (!hs) return void 0;');
    }
    lines.push('    let best = void 0, bestSpan = Infinity;');
    lines.push('    for (let i = 0; i < hs.length; i++) { const h = hs[i]; if (bid < h[0] || bid > h[1]) continue; const sp = h[1] - h[0]; if (best === void 0 || sp < bestSpan) { best = h; bestSpan = sp; } }');
    lines.push('    return best;');
    lines.push('  };');
  }

  return lines;
}
