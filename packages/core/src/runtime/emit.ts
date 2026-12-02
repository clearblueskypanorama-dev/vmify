import { collectUsedOpcodes } from '../backends/register.js';
import { Op } from '../isa/spec.js';
import { DEFAULT_MAX_CALL_DEPTH } from '../options.js';
import type { VmFunction, VmProgram } from './types.js';

export interface EmitRuntimeOptions {
  /** Runtime function name invoked by stubs/entry. Default: '__vmify_run'. */
  runtimeFnName?: string;
  /** Maximum virtual call stack depth. Default: 9600. */
  maxCallDepth?: number;
}

function serializeConst(value: unknown): string {
  if (value === undefined) return 'void 0';
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return '-0';
    if (Number.isNaN(value)) return 'NaN';
    if (value === Infinity) return 'Infinity';
    if (value === -Infinity) return '-Infinity';
    return String(value);
  }
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (typeof value === 'string') return JSON.stringify(value);
  throw new TypeError(`Unsupported VM constant value type: ${typeof value}`);
}

function serializeBlocks(blocks: NonNullable<VmFunction['blocks']>): string {
  return `b:[${blocks.map((b) => `[${String(b.id)},${String(b.offset)}]`).join(',')}]`;
}

function serializeHandlers(handlers: NonNullable<VmFunction['handlers']>): string {
  return `h:[${handlers
    .map((h) => {
      const base = `[${String(h.tryStart)},${String(h.tryEnd)},${String(h.catchOffset)},${h.catchSlot === null ? -1 : String(h.catchSlot)}`;
      return h.catchNode === undefined ? `${base}]` : `${base},${String(h.catchNode)}]`;
    })
    .join(',')}]`;
}

function serializeFunction(fn: VmFunction): string {
  const hasNodes = fn.nodes !== undefined && fn.nodes.length > 0;
  const fields: string[] = hasNodes
    ? [`s:${String(fn.slotCount)}`, `p:${String(fn.paramCount)}`]
    : [
        `c:new Uint16Array([${Array.from(fn.code).join(',')}])`,
        `k:[${fn.consts.map(serializeConst).join(',')}]`,
        `s:${String(fn.slotCount)}`,
        `p:${String(fn.paramCount)}`,
      ];
  if (fn.capturedSlots.length > 0) {
    fields.push(`u:[${fn.capturedSlots.join(',')}]`);
  }
  if (hasNodes) {
    fields.push(
      `n:[${fn.nodes!
        .map((node) => {
          const nodeFields = [
            `c:new Uint16Array([${Array.from(node.code).join(',')}])`,
            `k:[${node.consts.map(serializeConst).join(',')}]`,
          ];
          if (node.blocks.length > 0) nodeFields.push(serializeBlocks(node.blocks));
          if (node.handlers.length > 0) nodeFields.push(serializeHandlers(node.handlers));
          return `{${nodeFields.join(',')}}`;
        })
        .join(',')}]`,
    );
  } else if (
    fn.blocks !== undefined &&
    fn.blocks.length > 0 &&
    fn.handlers !== undefined &&
    fn.handlers.length > 0
  ) {
    fields.push(serializeBlocks(fn.blocks));
    fields.push(serializeHandlers(fn.handlers));
  }
  if (fn.isAsync === true) fields.push('a:1');
  if (fn.isArrow === true) fields.push('w:1');
  return `{${fields.join(',')}}`;
}

function hasAny(set: ReadonlySet<number>, ops: readonly number[]): boolean {
  return ops.some((op) => set.has(op));
}

/**
 * Generates a self-contained, CSP-safe (zero `eval`/`new Function`),
 * tree-shaken JS Register VM runtime containing ONLY the opcode handlers and
 * helpers referenced by `program`.
 */
export function emitStandaloneRuntime(
  program: VmProgram,
  options: EmitRuntimeOptions = {},
): string {
  const fnName = options.runtimeFnName ?? '__vmify_run';
  const maxCallDepth = options.maxCallDepth ?? DEFAULT_MAX_CALL_DEPTH;
  const used = collectUsedOpcodes(program);

  const hasAsync = program.functions.some((fn) => fn.isAsync === true) || used.has(Op.AWAIT);
  const hasMesh = program.functions.some((fn) => fn.nodes !== undefined && fn.nodes.length > 0);
  const hasHandlers = program.functions.some(
    (fn) =>
      (fn.handlers?.length ?? 0) > 0 ||
      (fn.nodes?.some((node) => node.handlers.length > 0) ?? false),
  );
  const needsClass = hasAny(used, [
    Op.MAKE_CLASS,
    Op.GET_SUPER,
    Op.CALL_SUPER,
    Op.SUPER_CALL,
    Op.SUPER_CALL_ARGS,
  ]);
  const needsClosures =
    needsClass ||
    hasAny(used, [
      Op.MAKE_FUNCTION,
      Op.MAKE_CLOSURE,
      Op.CALL,
      Op.CALL_ARGS,
      Op.CALL_METHOD,
      Op.NEW,
      Op.NEW_ARGS,
      Op.SET_HOME,
    ]);
  const needsArgs = used.has(Op.GET_ARGS);
  const needsSpread = used.has(Op.OBJ_SPREAD);
  const needsArrayRest = used.has(Op.ARRAY_REST);
  const needsObjRest = used.has(Op.OBJECT_REST);
  const needsNumeric = hasAny(used, [Op.INC, Op.DEC, Op.POST_INC, Op.POST_DEC]);
  const needsGlobals = hasAny(used, [Op.LOAD_GLOBAL, Op.STORE_GLOBAL, Op.TYPEOF_GLOBAL]);
  const needsTdz =
    needsGlobals ||
    hasAny(used, [Op.LOAD_UNINIT, Op.CHECK_TDZ, Op.CELL_GET, Op.TYPEOF]);

  const lines: string[] = [];
  lines.push(`const ${fnName} = (() => {`);
  lines.push(`  const _P = [${program.functions.map(serializeFunction).join(',')}];`);
  lines.push(`  const _D = ${String(maxCallDepth)};`);
  if (needsTdz) lines.push('  const _T = Symbol();');
  if (hasMesh) {
    lines.push('  const _nz = (f) => f.fn.n ? f.fn.n[f.nd || 0] : f.fn;');
  }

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
    lines.push('      const o = _dr(m.ctx, { fs: [_mf(m.id, a, -1, ct, m.cells, void 0, m.hm)], cap: null });');
    lines.push('      return o.v;');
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

  lines.push('  const _mf = (id, a, rd, tv, cells, ct, hm, cc) => {');
  lines.push('    const fn = _P[id];');
  lines.push('    const sl = new Array(fn.s).fill(void 0);');
  lines.push('    const cp = Math.min(a.length, fn.p);');
  lines.push('    for (let i = 0; i < cp; i++) sl[i] = a[i];');
  lines.push('    if (cells && fn.u) for (let i = 0; i < Math.min(cells.length, fn.u.length); i++) sl[fn.u[i]] = cells[i];');
  lines.push(
    `    return { fn, sl, pc: 0, rd, tv, a, ao: void 0, ct, hm, cc: cc || null, sc: false${hasMesh ? ', nd: 0' : ''} };`,
  );
  lines.push('  };');

  // Build only the used opcode handler cases (Handler Tree-Shaking).
  const cases = buildTreeShakenCases(used, hasAsync, needsClass, needsClosures, hasMesh);

  lines.push('  const _dr = (ctx, ex, pt) => {');
  lines.push('    const fs = ex.fs;');
  lines.push('    const enter = (id, a, rd, tv, cells, ct, hm, cc) => {');
  lines.push('      if (fs.length >= _D) throw new RangeError("Maximum call stack size exceeded");');
  lines.push('      const f = _mf(id, a, rd, tv, cells, ct, hm, cc); fs.push(f); return f;');
  lines.push('    };');
  if (hasMesh) {
    lines.push('    let f = fs[fs.length - 1], _g = _nz(f), c = _g.c, k = _g.k, s = f.sl, tv = f.tv, pc = f.pc;');
  } else {
    lines.push('    let f = fs[fs.length - 1], c = f.fn.c, k = f.fn.k, s = f.sl, tv = f.tv, pc = f.pc;');
  }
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
        lines.push('          if (h !== void 0) { if (h[3] >= 0) s[h[3]] = e; if (h[4] !== void 0) f.nd = h[4]; const _q = _nz(f); c = _q.c; k = _q.k; pc = h[2]; break; }');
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
      hasMesh
        ? '          f = ca; const _q = _nz(ca); c = _q.c; k = _q.k; s = ca.sl; tv = ca.tv; pc = ca.pc > 0 ? ca.pc - 1 : 0;'
        : '          f = ca; c = ca.fn.c; k = ca.fn.k; s = ca.sl; tv = ca.tv; pc = ca.pc > 0 ? ca.pc - 1 : 0;',
    );
    lines.push('        }');
    lines.push('      }');
    lines.push('    }');
  }
  lines.push('  };');

  if (hasAsync) {
    lines.push('  const _sr = (ctx, r) => { Promise.resolve(r.pr).then((v) => _ra(ctx, r, true, v), (e) => _ra(ctx, r, false, e)); };');
    lines.push('  const _ra = (ctx, r, ok, v) => {');
    lines.push('    if (ok) { r.f.pc = r.rp; r.f.sl[r.dst] = v; } else { r.f.pc = r.ap; }');
    lines.push('    try { const o = ok ? _dr(ctx, { fs: r.fs, cap: r.cap }) : _dr(ctx, { fs: r.fs, cap: r.cap }, { v }); if (o.k === 2) _sr(ctx, o.r); }');
    lines.push('    catch (e) { r.cap.rj(e); }');
    lines.push('  };');
    lines.push('  const _sa = (ctx, id, a, cells, tv, hm) => {');
    lines.push('    let rs, rj; const p = new Promise((a1, a2) => { rs = a1; rj = a2; });');
    lines.push('    const cap = { p, rs, rj };');
    lines.push('    try { const o = _dr(ctx, { fs: [_mf(id, a, -1, tv, cells, void 0, hm)], cap }); if (o.k === 2) _sr(ctx, o.r); }');
    lines.push('    catch (e) { rj(e); }');
    lines.push('    return p;');
    lines.push('  };');
  }

  lines.push('  return (id, a, tv, env) => {');
  lines.push('    const ctx = { env };');
  lines.push('    const args = a ? Array.from(a) : [];');
  if (hasAsync) {
    lines.push('    if (_P[id].a) return _sa(ctx, id, args, [], tv, void 0);');
  }
  lines.push('    return _dr(ctx, { fs: [_mf(id, args, -1, tv, [], void 0, void 0)], cap: null }).v;');
  lines.push('  };');
  lines.push('})();');

  return lines.join('\n');
}

function buildTreeShakenCases(
  used: ReadonlySet<number>,
  hasAsync: boolean,
  needsClass: boolean,
  needsClosures: boolean,
  hasMesh: boolean,
): string[] {
  const arms: string[] = [];
  const add = (op: number, body: string): void => {
    if (used.has(op)) arms.push(`case ${String(op)}: { ${body} break; }`);
  };
  const reload = hasMesh ? 'const _q = _nz(f); c = _q.c; k = _q.k;' : 'c = f.fn.c; k = f.fn.k;';

  add(Op.CONST, 's[c[pc+1]] = k[c[pc+2]]; pc += 3;');
  add(Op.MOV, 's[c[pc+1]] = s[c[pc+2]]; pc += 3;');
  add(Op.ADD_I32, 's[c[pc+1]] = (s[c[pc+2]] + s[c[pc+3]]) | 0; pc += 4;');
  add(Op.SUB_I32, 's[c[pc+1]] = (s[c[pc+2]] - s[c[pc+3]]) | 0; pc += 4;');
  add(Op.MUL_I32, 's[c[pc+1]] = (s[c[pc+2]] * s[c[pc+3]]) | 0; pc += 4;');
  add(Op.IMUL32, 's[c[pc+1]] = Math.imul(s[c[pc+2]], s[c[pc+3]]); pc += 4;');
  add(Op.BIT_AND, 's[c[pc+1]] = s[c[pc+2]] & s[c[pc+3]]; pc += 4;');
  add(Op.BIT_OR, 's[c[pc+1]] = s[c[pc+2]] | s[c[pc+3]]; pc += 4;');
  add(Op.BIT_XOR, 's[c[pc+1]] = s[c[pc+2]] ^ s[c[pc+3]]; pc += 4;');
  add(Op.SHL, 's[c[pc+1]] = s[c[pc+2]] << s[c[pc+3]]; pc += 4;');
  add(Op.SHR, 's[c[pc+1]] = s[c[pc+2]] >> s[c[pc+3]]; pc += 4;');
  add(Op.USHR, 's[c[pc+1]] = s[c[pc+2]] >>> s[c[pc+3]]; pc += 4;');
  add(Op.LT, 's[c[pc+1]] = s[c[pc+2]] < s[c[pc+3]]; pc += 4;');
  add(Op.LTE, 's[c[pc+1]] = s[c[pc+2]] <= s[c[pc+3]]; pc += 4;');
  add(Op.GT, 's[c[pc+1]] = s[c[pc+2]] > s[c[pc+3]]; pc += 4;');
  add(Op.GTE, 's[c[pc+1]] = s[c[pc+2]] >= s[c[pc+3]]; pc += 4;');
  add(Op.SEQ, 's[c[pc+1]] = s[c[pc+2]] === s[c[pc+3]]; pc += 4;');
  add(Op.JMP, 'pc = c[pc+1];');
  add(Op.JMP_IF_FALSE, 'pc = s[c[pc+1]] ? pc + 3 : c[pc+2];');
  if (hasMesh) {
    add(Op.MESH_JUMP, 'const nd = c[pc+1], np = c[pc+2]; f.nd = nd; const nn = _nz(f); c = nn.c; k = nn.k; pc = np;');
  }
  add(Op.JLT, 'pc = s[c[pc+1]] < s[c[pc+2]] ? pc + 4 : c[pc+3];');
  add(Op.JGT, 'pc = s[c[pc+1]] > s[c[pc+2]] ? pc + 4 : c[pc+3];');
  add(Op.JSEQ, 'pc = s[c[pc+1]] === s[c[pc+2]] ? pc + 4 : c[pc+3];');
  add(Op.JBITNZ, 'pc = (s[c[pc+1]] & s[c[pc+2]]) !== 0 ? c[pc+3] : pc + 4;');
  add(Op.XOR_USHR, 'const d = c[pc+1], v = s[d]; s[d] = v ^ (v >>> s[c[pc+2]]); pc += 3;');
  add(Op.ROTL, 'const d = c[pc+1], v = s[d], sh = s[c[pc+2]] & 31; s[d] = (v << sh) | (v >>> ((32 - sh) & 31)); pc += 3;');
  add(Op.ADD_JMP, 'const d = c[pc+1]; s[d] = (s[d] + s[c[pc+2]]) | 0; pc = c[pc+3];');

  add(
    Op.CALL_DIRECT,
    `const d = c[pc+1], id = c[pc+2], ac = c[pc+3], as = c[pc+4], ca = [];
     for (let i = 0; i < ac; i++) ca.push(s[as + i]);
     ${hasAsync ? 'if (_P[id].a) { s[d] = _sa(ctx, id, ca, [], void 0, void 0); pc += 5; break; }' : ''}
     f.pc = pc + 5; f = enter(id, ca, d, void 0); ${reload} s = f.sl; tv = f.tv; pc = 0;`,
  );

  if (needsClosures) {
    add(
      Op.CALL,
      `const d = c[pc+1], fn = s[c[pc+2]], ac = c[pc+3], as = c[pc+4], ca = [];
       for (let i = 0; i < ac; i++) ca.push(s[as + i]);
       const m = _gm(fn);
       if (m !== void 0) {
         const t = _P[m.id], bt = t.w ? m.tv : void 0;
         ${hasAsync ? 'if (t.a) { s[d] = _sa(ctx, m.id, ca, m.cells, bt, m.hm); pc += 5; break; }' : ''}
         f.pc = pc + 5; f = enter(m.id, ca, d, bt, m.cells, void 0, m.hm); ${reload} s = f.sl; tv = f.tv; pc = 0; break;
       }
       if (typeof fn !== "function") throw new TypeError(String(fn) + " is not a function");
       s[d] = fn.apply(void 0, ca); pc += 5;`,
    );
    add(
      Op.CALL_ARGS,
      `const d = c[pc+1], fn = s[c[pc+2]], ta = s[c[pc+3]], ca = s[c[pc+4]], m = _gm(fn);
       if (m !== void 0) {
         const t = _P[m.id], bt = t.w ? m.tv : ta;
         ${hasAsync ? 'if (t.a) { s[d] = _sa(ctx, m.id, ca, m.cells, bt, m.hm); pc += 5; break; }' : ''}
         f.pc = pc + 5; f = enter(m.id, ca, d, bt, m.cells, void 0, m.hm); ${reload} s = f.sl; tv = f.tv; pc = 0; break;
       }
       if (typeof fn !== "function") throw new TypeError(String(fn) + " is not a function");
       s[d] = fn.apply(ta, ca); pc += 5;`,
    );
    add(
      Op.CALL_METHOD,
      `const d = c[pc+1], rc = s[c[pc+2]], ky = s[c[pc+3]], ac = c[pc+4], as = c[pc+5];
       if (rc == null) throw new TypeError("Cannot read properties of " + String(rc));
       const fn = rc[ky], ca = [];
       for (let i = 0; i < ac; i++) ca.push(s[as + i]);
       const m = _gm(fn);
       if (m !== void 0) {
         const t = _P[m.id], bt = t.w ? m.tv : rc;
         ${hasAsync ? 'if (t.a) { s[d] = _sa(ctx, m.id, ca, m.cells, bt, m.hm); pc += 6; break; }' : ''}
         f.pc = pc + 6; f = enter(m.id, ca, d, bt, m.cells, void 0, m.hm); ${reload} s = f.sl; tv = f.tv; pc = 0; break;
       }
       if (typeof fn !== "function") throw new TypeError(String(ky) + " is not a function");
       s[d] = fn.apply(rc, ca); pc += 6;`,
    );
    add(Op.MAKE_FUNCTION, 's[c[pc+1]] = _cc(ctx, c[pc+2], [], tv, f.hm); pc += 3;');
    add(
      Op.MAKE_CLOSURE,
      'const n = c[pc+3], st = c[pc+4], cs = []; for (let i = 0; i < n; i++) cs.push(s[st + i]); s[c[pc+1]] = _cc(ctx, c[pc+2], cs, tv, f.hm); pc += 5;',
    );
    add(Op.SET_HOME, 'const m = _gm(s[c[pc+1]]); if (m !== void 0) m.hm = s[c[pc+2]]; pc += 3;');
    add(
      Op.NEW,
      `const d = c[pc+1], ct = s[c[pc+2]], ac = c[pc+3], as = c[pc+4], ca = [];
       for (let i = 0; i < ac; i++) ca.push(s[as + i]);
       if (_gm(ct) !== void 0) throw new TypeError("constructing virtualized functions is not supported yet");
       ${
         needsClass
           ? `if (_ic(ct)) {
         const ins = Object.create(ct.prototype);
         let ow = ct; while (ow !== null && ow.ctor === null) ow = ow.parent;
         if (ow === null || ow.ctor === null) { s[d] = ins; pc += 5; break; }
         const om = _gm(ow.ctor);
         f.pc = pc + 5; f = enter(om.id, ca, d, ins, om.cells, ins, om.hm, ow); ${reload} s = f.sl; tv = f.tv; pc = 0; break;
       }`
           : ''
       }
       if (typeof ct !== "function") throw new TypeError(String(ct) + " is not a constructor");
       s[d] = Reflect.construct(ct, ca); pc += 5;`,
    );
    add(
      Op.NEW_ARGS,
      `const d = c[pc+1], ct = s[c[pc+2]], ca = s[c[pc+3]];
       if (_gm(ct) !== void 0) throw new TypeError("constructing virtualized functions is not supported yet");
       ${
         needsClass
           ? `if (_ic(ct)) {
         const ins = Object.create(ct.prototype);
         let ow = ct; while (ow !== null && ow.ctor === null) ow = ow.parent;
         if (ow === null || ow.ctor === null) { s[d] = ins; pc += 4; break; }
         const om = _gm(ow.ctor);
         f.pc = pc + 4; f = enter(om.id, ca, d, ins, om.cells, ins, om.hm, ow); ${reload} s = f.sl; tv = f.tv; pc = 0; break;
       }`
           : ''
       }
       if (typeof ct !== "function") throw new TypeError(String(ct) + " is not a constructor");
       s[d] = Reflect.construct(ct, ca); pc += 4;`,
    );
  }

  add(Op.GET_THIS, 's[c[pc+1]] = tv; pc += 2;');
  add(Op.CELL_NEW, 's[c[pc+1]] = { value: s[c[pc+2]] }; pc += 3;');
  add(Op.CELL_GET, 'const cl = s[c[pc+2]]; if (cl.value === _T) throw new ReferenceError("TDZ"); s[c[pc+1]] = cl.value; pc += 3;');
  add(Op.CELL_SET, 's[c[pc+1]].value = s[c[pc+2]]; pc += 3;');

  if (needsClass) {
    add(
      Op.MAKE_CLASS,
      'const ct = s[c[pc+2]], pr = s[c[pc+3]], nm = k[c[pc+4]]; if (pr !== null && !_ic(pr)) throw new TypeError("Class extends value is not a constructor"); s[c[pc+1]] = new _Cls(ct, nm, pr); pc += 5;',
    );
    add(Op.GET_SUPER, 's[c[pc+1]] = Reflect.get(_sb(f.hm), s[c[pc+2]], tv); pc += 3;');
    add(
      Op.CALL_SUPER,
      `const d = c[pc+1], b = _sb(f.hm), ky = s[c[pc+2]], ac = c[pc+3], as = c[pc+4], fn = Reflect.get(b, ky, tv), ca = [];
       for (let i = 0; i < ac; i++) ca.push(s[as + i]);
       const m = _gm(fn);
       if (m !== void 0) {
         const t = _P[m.id], bt = t.w ? m.tv : tv;
         ${hasAsync ? 'if (t.a) { s[d] = _sa(ctx, m.id, ca, m.cells, bt, m.hm); pc += 5; break; }' : ''}
         f.pc = pc + 5; f = enter(m.id, ca, d, bt, m.cells, void 0, m.hm); ${reload} s = f.sl; tv = f.tv; pc = 0; break;
       }
       if (typeof fn !== "function") throw new TypeError(String(ky) + " is not a function");
       s[d] = fn.apply(tv, ca); pc += 5;`,
    );
    add(
      Op.SUPER_CALL,
      `const d = c[pc+1], ac = c[pc+2], as = c[pc+3], ow = f.cc;
       if (ow === null || ow.parent === null) throw new TypeError("super() invalid");
       if (f.sc) throw new ReferenceError("Super constructor may only be called once");
       f.sc = true;
       let t = ow.parent; while (t !== null && t.ctor === null) t = t.parent;
       if (t === null || t.ctor === null) { s[d] = tv; pc += 4; break; }
       const tm = _gm(t.ctor), ca = []; for (let i = 0; i < ac; i++) ca.push(s[as + i]);
       f.pc = pc + 4; f = enter(tm.id, ca, d, tv, tm.cells, tv, tm.hm, t); ${reload} s = f.sl; tv = f.tv; pc = 0;`,
    );
    add(
      Op.SUPER_CALL_ARGS,
      `const d = c[pc+1], ca = s[c[pc+2]], ow = f.cc;
       if (ow === null || ow.parent === null) throw new TypeError("super() invalid");
       if (f.sc) throw new ReferenceError("Super constructor may only be called once");
       f.sc = true;
       let t = ow.parent; while (t !== null && t.ctor === null) t = t.parent;
       if (t === null || t.ctor === null) { s[d] = tv; pc += 3; break; }
       const tm = _gm(t.ctor);
       f.pc = pc + 3; f = enter(tm.id, ca, d, tv, tm.cells, tv, tm.hm, t); ${reload} s = f.sl; tv = f.tv; pc = 0;`,
    );
  }

  add(
    Op.SET_THIS,
    'const v = s[c[pc+1]]; if (v === null || (typeof v !== "object" && typeof v !== "function")) throw new TypeError("Super constructor must return an object"); tv = v; f.tv = v; if (f.ct !== void 0) f.ct = v; pc += 2;',
  );
  add(Op.GET_ARGS, 'f.ao ??= _ca(f.a); s[c[pc+1]] = f.ao; pc += 2;');
  add(Op.REQUIRE_OBJECT, 'const v = s[c[pc+1]]; if (v === null || (typeof v !== "object" && typeof v !== "function")) throw new TypeError("Iterator result is not an object"); pc += 2;');
  add(Op.REST_ARGS, 's[c[pc+1]] = f.a.slice(c[pc+2]); pc += 3;');
  add(Op.ARRAY_REST, 's[c[pc+1]] = _ar(s[c[pc+2]], c[pc+3]); pc += 4;');
  add(Op.OBJECT_REST, 's[c[pc+1]] = _or(s[c[pc+2]], s[c[pc+3]]); pc += 4;');
  add(Op.NEW_REGEXP, 's[c[pc+1]] = new RegExp(k[c[pc+2]], k[c[pc+3]]); pc += 4;');
  add(
    Op.RET,
    `let v = s[c[pc+1]];
     if (f.ct !== void 0 && (v === null || (typeof v !== "object" && typeof v !== "function"))) v = f.ct;
     fs.pop();
     const ca = fs[fs.length - 1];
     if (ca === void 0) { ${hasAsync ? 'if (ex.cap !== null) { ex.cap.rs(v); return { k: 1 }; }' : ''} return { k: 0, v }; }
     ca.sl[f.rd] = v; f = ca; ${hasMesh ? 'const _q = _nz(ca); c = _q.c; k = _q.k;' : 'c = ca.fn.c; k = ca.fn.k;'} s = ca.sl; tv = ca.tv; pc = ca.pc;`,
  );
  if (hasAsync) {
    add(
      Op.AWAIT,
      'const d = c[pc+1], pr = s[c[pc+2]], rp = c[pc+3]; if (ex.cap === null) throw new TypeError("await outside async"); f.pc = rp; return { k: 2, r: { fs, f, dst: d, ap: pc, rp, pr, cap: ex.cap } };',
    );
  }
  add(Op.ADD_ANY, 's[c[pc+1]] = s[c[pc+2]] + s[c[pc+3]]; pc += 4;');
  add(Op.SUB_ANY, 's[c[pc+1]] = s[c[pc+2]] - s[c[pc+3]]; pc += 4;');
  add(Op.MUL_ANY, 's[c[pc+1]] = s[c[pc+2]] * s[c[pc+3]]; pc += 4;');
  add(Op.DIV_ANY, 's[c[pc+1]] = s[c[pc+2]] / s[c[pc+3]]; pc += 4;');
  add(Op.MOD_ANY, 's[c[pc+1]] = s[c[pc+2]] % s[c[pc+3]]; pc += 4;');
  add(Op.POW_ANY, 's[c[pc+1]] = s[c[pc+2]] ** s[c[pc+3]]; pc += 4;');
  add(Op.EQ, 's[c[pc+1]] = s[c[pc+2]] == s[c[pc+3]]; pc += 4;');
  add(Op.NEQ, 's[c[pc+1]] = s[c[pc+2]] != s[c[pc+3]]; pc += 4;');
  add(Op.SNEQ, 's[c[pc+1]] = s[c[pc+2]] !== s[c[pc+3]]; pc += 4;');
  add(Op.NEG, 's[c[pc+1]] = -s[c[pc+2]]; pc += 3;');
  add(Op.POS, 's[c[pc+1]] = +s[c[pc+2]]; pc += 3;');
  add(Op.NOT, 's[c[pc+1]] = !s[c[pc+2]]; pc += 3;');
  add(Op.BIT_NOT, 's[c[pc+1]] = ~s[c[pc+2]]; pc += 3;');
  add(
    Op.TYPEOF,
    `const v = s[c[pc+2]]; if (v === _T) throw new ReferenceError("TDZ"); s[c[pc+1]] = ${needsClass ? '_ic(v) ? "function" : ' : ''}typeof v; pc += 3;`,
  );
  add(Op.LOAD_GLOBAL, 's[c[pc+1]] = _lg(ctx, k[c[pc+2]]); pc += 3;');
  add(Op.STORE_GLOBAL, '_sg(ctx, k[c[pc+1]], s[c[pc+2]], c[pc+3] !== 0); pc += 4;');
  add(Op.TYPEOF_GLOBAL, 's[c[pc+1]] = _tg(ctx, k[c[pc+2]]); pc += 3;');
  add(Op.LOAD_UNINIT, 's[c[pc+1]] = _T; pc += 2;');
  add(Op.CHECK_TDZ, 'if (s[c[pc+1]] === _T) throw new ReferenceError("TDZ"); pc += 2;');
  add(Op.INC, 'const t = c[pc+1]; s[t] = _sn(s[t], 1); pc += 2;');
  add(Op.DEC, 'const t = c[pc+1]; s[t] = _sn(s[t], -1); pc += 2;');
  add(Op.POST_INC, 'const d = c[pc+1], r = c[pc+2], o = _tn(s[r]); if (d !== r) s[d] = o; s[r] = typeof o === "bigint" ? o + 1n : o + 1; pc += 3;');
  add(Op.POST_DEC, 'const d = c[pc+1], r = c[pc+2], o = _tn(s[r]); if (d !== r) s[d] = o; s[r] = typeof o === "bigint" ? o - 1n : o - 1; pc += 3;');
  add(Op.THROW, 'throw s[c[pc+1]];');
  add(Op.OBJ_NEW, 's[c[pc+1]] = {}; pc += 2;');
  add(Op.OBJ_SPREAD, '_cp(s[c[pc+1]], s[c[pc+2]]); pc += 3;');
  add(Op.ARR_NEW, 'const n = c[pc+2], st = c[pc+3], a = []; for (let i = 0; i < n; i++) a.push(s[st + i]); s[c[pc+1]] = a; pc += 4;');
  add(Op.ARR_PUSH, 's[c[pc+1]].push(s[c[pc+2]]); pc += 3;');
  add(Op.GET_PROP, 'const t = s[c[pc+2]], ky = s[c[pc+3]]; if (t == null) throw new TypeError("Cannot read properties of " + String(t)); s[c[pc+1]] = t[ky]; pc += 4;');
  add(Op.SET_PROP, 'const t = s[c[pc+1]], ky = s[c[pc+2]]; if (!Reflect.set(t, ky, s[c[pc+3]]) && c[pc+4]) throw new TypeError("Cannot assign to read only property"); pc += 5;');
  add(Op.DEL_PROP, 'const t = s[c[pc+2]], ky = s[c[pc+3]]; if (t == null) throw new TypeError("Cannot convert undefined or null to object"); const ok = Reflect.deleteProperty(Object(t), ky); if (!ok && c[pc+4]) throw new TypeError("Cannot delete property"); s[c[pc+1]] = ok; pc += 5;');
  add(Op.IN, 's[c[pc+1]] = Reflect.has(s[c[pc+3]], s[c[pc+2]]); pc += 4;');

  return arms;
}
