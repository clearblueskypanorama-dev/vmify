import { Op } from '../../isa/spec.js';
import type { AsyncHopPolicy, FiberPolicy } from '../types.js';
import type { RuntimeFeatures } from '../features.js';
import { int32Expression, type MbaOptions } from '../codegen/mba.js';
import { synthesisCall, type SynthesisOptions } from '../codegen/synthesis.js';
import { emitNodeTransition, slotRemapStatement } from './transition.js';

/** Records one handler body; the caller chooses the physical `case` label. */
type Add = (opcode: number, body: string) => void;

/**
 * Arms are emitted in ISA order so generated output stays stable across
 * refactors. Every control transfer re-binds the frame cursor, so a node
 * switch is a plain field update instead of a re-resolution of `fn`/`nd`.
 */
const RELOAD = 'c = f.c; k = f.k;';

const constAt = (perCall: boolean | undefined, index: string): string =>
  perCall === true ? `_ck(f, ${index})` : `k[${index}]`;

function emitArithmetic(
  add: Add,
  mba?: MbaOptions,
  perCall?: boolean,
  synthesis?: SynthesisOptions,
): void {
  const left = 's[c[pc+2]]';
  const right = 's[c[pc+3]]';
  const mbaOn = mba?.enabled === true;
  const int32Arm = (op: number): string => {
    const call = synthesisCall(synthesis, op, left, right);
    if (call !== undefined) return `s[c[pc+1]] = ${call}; pc += 4;`;
    if (!mbaOn) return `s[c[pc+1]] = ${int32Expression(op, left, right)!}; pc += 4;`;
    return `const _x = ${left}, _y = ${right}; s[c[pc+1]] = ${int32Expression(op, '_x', '_y', mba)!}; pc += 4;`;
  };
  add(Op.CONST, `s[c[pc+1]] = ${constAt(perCall, 'c[pc+2]')}; pc += 3;`);
  add(Op.MOV, 's[c[pc+1]] = s[c[pc+2]]; pc += 3;');
  add(Op.ADD_I32, int32Arm(Op.ADD_I32));
  add(Op.SUB_I32, int32Arm(Op.SUB_I32));
  add(Op.MUL_I32, 's[c[pc+1]] = (s[c[pc+2]] * s[c[pc+3]]) | 0; pc += 4;');
  add(Op.IMUL32, 's[c[pc+1]] = Math.imul(s[c[pc+2]], s[c[pc+3]]); pc += 4;');
  add(Op.BIT_AND, 's[c[pc+1]] = s[c[pc+2]] & s[c[pc+3]]; pc += 4;');
  add(Op.BIT_OR, 's[c[pc+1]] = s[c[pc+2]] | s[c[pc+3]]; pc += 4;');
  add(Op.BIT_XOR, int32Arm(Op.BIT_XOR));
  add(Op.SHL, 's[c[pc+1]] = s[c[pc+2]] << s[c[pc+3]]; pc += 4;');
  add(Op.SHR, 's[c[pc+1]] = s[c[pc+2]] >> s[c[pc+3]]; pc += 4;');
  add(Op.USHR, 's[c[pc+1]] = s[c[pc+2]] >>> s[c[pc+3]]; pc += 4;');
  add(Op.LT, 's[c[pc+1]] = s[c[pc+2]] < s[c[pc+3]]; pc += 4;');
  add(Op.LTE, 's[c[pc+1]] = s[c[pc+2]] <= s[c[pc+3]]; pc += 4;');
  add(Op.GT, 's[c[pc+1]] = s[c[pc+2]] > s[c[pc+3]]; pc += 4;');
  add(Op.GTE, 's[c[pc+1]] = s[c[pc+2]] >= s[c[pc+3]]; pc += 4;');
  add(Op.SEQ, 's[c[pc+1]] = s[c[pc+2]] === s[c[pc+3]]; pc += 4;');
}

function emitControlFlow(
  add: Add,
  features: RuntimeFeatures,
  hops?: AsyncHopPolicy,
  fiber?: FiberPolicy,
): void {
  add(Op.JMP, 'pc = c[pc+1];');
  add(Op.JMP_IF_FALSE, 'pc = s[c[pc+1]] ? pc + 3 : c[pc+2];');
  if (features.hasMesh) {
    const remap = slotRemapStatement(features);
    const awaitGate = hops?.allowPrelude === true ? '' : 'f.aw && ';
    const guard =
      hops === undefined
        ? ''
        : `const _hp = ex.cap !== null && f.fn.a && ${awaitGate}f.hc < ctx.hop.b && _nd !== f.nd && _nd < 32 && ((f.vn >>> _nd) & 1) === 0;`;
    const commit =
      hops === undefined
        ? ''
        : 'if (_nd < 32) f.vn |= 1 << _nd; if (_hp) { f.pc = pc; f.hc++; return { k: 2, r: { fs, f, hk: 1, mc: (f.hc + ctx.hop.s) & 1, cap: ex.cap } }; }';
    const fiberSlice =
      fiber === undefined
        ? ''
        : features.hasHandlers
          ? 'if (!f.fn.a && _fl <= 0) { const _bid = _bi(f.fn, f.nd, np); if (_bid === void 0 || _ha(f.fn, f.nd, _bid) === void 0) _fl = _fs(ex, _fb - _fl); } '
          : 'if (!f.fn.a && _fl <= 0) _fl = _fs(ex, _fb - _fl); ';
    add(
      Op.MESH_JUMP,
      `const _nd = c[pc+1], np = c[pc+2], _nn = f.fn.n[_nd];
       ${guard}
       ${emitNodeTransition(features, { before: remap, tail: 'pc = np;' })}
       ${fiberSlice}
       ${commit}`,
    );
  }
  if (features.hasChaos) {
    const awaitGate = hops?.allowPrelude === true ? '' : 'f.aw && ';
    const guard =
      hops === undefined
        ? ''
        : `const _hp = ex.cap !== null && f.fn.a && ${awaitGate}f.hc < ctx.hop.b && _nd !== f.nd && _nd < 32 && ((f.vn >>> _nd) & 1) === 0;`;
    const commit =
      hops === undefined
        ? ''
        : 'if (_nd < 32) f.vn |= 1 << _nd; if (_hp) { f.pc = pc; f.hc++; return { k: 2, r: { fs, f, hk: 1, mc: (f.hc + ctx.hop.s) & 1, cap: ex.cap } }; }';
    const fiberSlice =
      fiber === undefined
        ? ''
        : features.hasHandlers
          ? 'if (!f.fn.a && _fl <= 0) { const _bid = _bi(f.fn, f.nd, pc); if (_bid === void 0 || _ha(f.fn, f.nd, _bid) === void 0) _fl = _fs(ex, _fb - _fl); } '
          : 'if (!f.fn.a && _fl <= 0) _fl = _fs(ex, _fb - _fl); ';
    add(
      Op.CHAOS_JUMP,
      `const _ce = f.fn.x[c[pc+1]], _csa = c[pc+2] >>> 0;
       let _cs = s, _cr = _csa;
       for (let _ci = 0; _ci < _ce.length; _ci++) {
         const _chp = _ce[_ci], _cres = _ch(_chp[0], _cs, _chp[1], _cr, _chp[2]);
         _cs = _cres.s; _cr = _cres.o;
       }
       const _nd = (_cr >>> 16) % f.fn.n.length, _nn = f.fn.n[_nd];
       ${guard}
       ${emitNodeTransition(features, { before: 'f.sl = _cs; s = _cs;', tail: 'pc = (_cr & 65535) % c.length;' })}
       ${fiberSlice}
       ${commit}`,
    );
  }
  add(Op.JLT, 'pc = s[c[pc+1]] < s[c[pc+2]] ? pc + 4 : c[pc+3];');
  add(Op.JGT, 'pc = s[c[pc+1]] > s[c[pc+2]] ? pc + 4 : c[pc+3];');
  add(Op.JSEQ, 'pc = s[c[pc+1]] === s[c[pc+2]] ? pc + 4 : c[pc+3];');
  add(Op.JBITNZ, 'pc = (s[c[pc+1]] & s[c[pc+2]]) !== 0 ? c[pc+3] : pc + 4;');
  add(Op.XOR_USHR, 'const d = c[pc+1], v = s[d]; s[d] = v ^ (v >>> s[c[pc+2]]); pc += 3;');
  add(
    Op.ROTL,
    'const d = c[pc+1], v = s[d], sh = s[c[pc+2]] & 31; s[d] = (v << sh) | (v >>> ((32 - sh) & 31)); pc += 3;',
  );
  add(Op.ADD_JMP, 'const d = c[pc+1]; s[d] = (s[d] + s[c[pc+2]]) | 0; pc = c[pc+3];');
}

function emitCalls(add: Add, features: RuntimeFeatures): void {
  const { hasAsync, needsClass, needsClosures } = features;

  add(
    Op.CALL_DIRECT,
    `const d = c[pc+1], id = c[pc+2], ac = c[pc+3], as = c[pc+4], ca = [];
     for (let i = 0; i < ac; i++) ca.push(s[as + i]);
     ${hasAsync ? 'if (_P[id].a) { s[d] = _sa(ctx, id, ca, [], void 0, void 0); pc += 5; break; }' : ''}
     f.pc = pc + 5; f = enter(id, ca, d, void 0); ${RELOAD} s = f.sl; tv = f.tv; pc = 0;`,
  );

  if (!needsClosures) return;

  add(
    Op.CALL,
    `const d = c[pc+1], fn = s[c[pc+2]], ac = c[pc+3], as = c[pc+4], ca = [];
     for (let i = 0; i < ac; i++) ca.push(s[as + i]);
     const m = _gm(fn);
     if (m !== void 0) {
       const t = _P[m.id], bt = t.w ? m.tv : void 0;
       ${hasAsync ? 'if (t.a) { s[d] = _sa(ctx, m.id, ca, m.cells, bt, m.hm); pc += 5; break; }' : ''}
       f.pc = pc + 5; f = enter(m.id, ca, d, bt, m.cells, void 0, m.hm); ${RELOAD} s = f.sl; tv = f.tv; pc = 0; break;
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
       f.pc = pc + 5; f = enter(m.id, ca, d, bt, m.cells, void 0, m.hm); ${RELOAD} s = f.sl; tv = f.tv; pc = 0; break;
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
       f.pc = pc + 6; f = enter(m.id, ca, d, bt, m.cells, void 0, m.hm); ${RELOAD} s = f.sl; tv = f.tv; pc = 0; break;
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
       f.pc = pc + 5; f = enter(om.id, ca, d, ins, om.cells, ins, om.hm, ow); ${RELOAD} s = f.sl; tv = f.tv; pc = 0; break;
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
       f.pc = pc + 4; f = enter(om.id, ca, d, ins, om.cells, ins, om.hm, ow); ${RELOAD} s = f.sl; tv = f.tv; pc = 0; break;
     }`
         : ''
     }
     if (typeof ct !== "function") throw new TypeError(String(ct) + " is not a constructor");
     s[d] = Reflect.construct(ct, ca); pc += 4;`,
  );
}

function emitCells(add: Add): void {
  add(Op.GET_THIS, 's[c[pc+1]] = tv; pc += 2;');
  add(Op.CELL_NEW, 's[c[pc+1]] = { value: s[c[pc+2]] }; pc += 3;');
  add(
    Op.CELL_GET,
    'const cl = s[c[pc+2]]; if (cl.value === _T) throw new ReferenceError("TDZ"); s[c[pc+1]] = cl.value; pc += 3;',
  );
  add(Op.CELL_SET, 's[c[pc+1]].value = s[c[pc+2]]; pc += 3;');
}

function emitClasses(add: Add, features: RuntimeFeatures, perCall?: boolean): void {
  const { hasAsync } = features;
  if (!features.needsClass) return;

  add(
    Op.MAKE_CLASS,
    `const ct = s[c[pc+2]], pr = s[c[pc+3]], nm = ${constAt(perCall, 'c[pc+4]')}; if (pr !== null && !_ic(pr)) throw new TypeError("Class extends value is not a constructor"); s[c[pc+1]] = new _Cls(ct, nm, pr); pc += 5;`,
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
       f.pc = pc + 5; f = enter(m.id, ca, d, bt, m.cells, void 0, m.hm); ${RELOAD} s = f.sl; tv = f.tv; pc = 0; break;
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
     f.pc = pc + 4; f = enter(tm.id, ca, d, tv, tm.cells, tv, tm.hm, t); ${RELOAD} s = f.sl; tv = f.tv; pc = 0;`,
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
     f.pc = pc + 3; f = enter(tm.id, ca, d, tv, tm.cells, tv, tm.hm, t); ${RELOAD} s = f.sl; tv = f.tv; pc = 0;`,
  );
}

function emitFrames(
  add: Add,
  features: RuntimeFeatures,
  hops?: AsyncHopPolicy,
  perCall?: boolean,
): void {
  const { hasAsync, hasNodePool } = features;

  add(
    Op.SET_THIS,
    'const v = s[c[pc+1]]; if (v === null || (typeof v !== "object" && typeof v !== "function")) throw new TypeError("Super constructor must return an object"); tv = v; f.tv = v; if (f.ct !== void 0) f.ct = v; pc += 2;',
  );
  add(Op.GET_ARGS, 'f.ao ??= _ca(f.a); s[c[pc+1]] = f.ao; pc += 2;');
  add(
    Op.REQUIRE_OBJECT,
    'const v = s[c[pc+1]]; if (v === null || (typeof v !== "object" && typeof v !== "function")) throw new TypeError("Iterator result is not an object"); pc += 2;',
  );
  add(Op.REST_ARGS, 's[c[pc+1]] = f.a.slice(c[pc+2]); pc += 3;');
  add(Op.ARRAY_REST, 's[c[pc+1]] = _ar(s[c[pc+2]], c[pc+3]); pc += 4;');
  add(Op.OBJECT_REST, 's[c[pc+1]] = _or(s[c[pc+2]], s[c[pc+3]]); pc += 4;');
  add(
    Op.NEW_REGEXP,
    `s[c[pc+1]] = new RegExp(${constAt(perCall, 'c[pc+2]')}, ${constAt(perCall, 'c[pc+3]')}); pc += 4;`,
  );
  add(
    Op.RET,
    `let v = s[c[pc+1]];
     if (f.ct !== void 0 && (v === null || (typeof v !== "object" && typeof v !== "function"))) v = f.ct;
     fs.pop();${perCall === true ? ' _xl(f);' : ''}${hasNodePool ? ' _nr(f.fid, f.nd);' : ''}
     const ca = fs[fs.length - 1];
     if (ca === void 0) { ${hasAsync ? 'if (ex.cap !== null) { ex.cap.rs(v); return { k: 1 }; }' : ''} return { k: 0, v }; }
     ca.sl[f.rd] = v;${hasNodePool ? ' if (ca.fn.n !== void 0) ca.c = _ne(ca.fid, ca.nd);' : ''} f = ca; c = ca.c; k = ca.k; s = ca.sl; tv = ca.tv; pc = ca.pc;`,
  );
  if (hasAsync) {
    add(
      Op.AWAIT,
      `const d = c[pc+1], pr = s[c[pc+2]], rp = c[pc+3]; if (ex.cap === null) throw new TypeError("await outside async"); ${hops === undefined ? '' : 'f.aw = 1; '}f.pc = rp; return { k: 2, r: { fs, f, dst: d, ap: pc, rp, pr, cap: ex.cap } };`,
    );
  }
}

function emitAnyValues(add: Add, features: RuntimeFeatures, perCall?: boolean): void {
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
    `const v = s[c[pc+2]]; if (v === _T) throw new ReferenceError("TDZ"); s[c[pc+1]] = ${features.needsClass ? '_ic(v) ? "function" : ' : ''}typeof v; pc += 3;`,
  );
  add(Op.LOAD_GLOBAL, `s[c[pc+1]] = _lg(ctx, ${constAt(perCall, 'c[pc+2]')}); pc += 3;`);
  add(
    Op.STORE_GLOBAL,
    `_sg(ctx, ${constAt(perCall, 'c[pc+1]')}, s[c[pc+2]], c[pc+3] !== 0); pc += 4;`,
  );
  add(
    Op.TYPEOF_GLOBAL,
    `s[c[pc+1]] = _tg(ctx, ${constAt(perCall, 'c[pc+2]')}); pc += 3;`,
  );
  add(Op.LOAD_UNINIT, 's[c[pc+1]] = _T; pc += 2;');
  add(Op.CHECK_TDZ, 'if (s[c[pc+1]] === _T) throw new ReferenceError("TDZ"); pc += 2;');
  add(Op.INC, 'const t = c[pc+1]; s[t] = _sn(s[t], 1); pc += 2;');
  add(Op.DEC, 'const t = c[pc+1]; s[t] = _sn(s[t], -1); pc += 2;');
  add(
    Op.POST_INC,
    'const d = c[pc+1], r = c[pc+2], o = _tn(s[r]); if (d !== r) s[d] = o; s[r] = typeof o === "bigint" ? o + 1n : o + 1; pc += 3;',
  );
  add(
    Op.POST_DEC,
    'const d = c[pc+1], r = c[pc+2], o = _tn(s[r]); if (d !== r) s[d] = o; s[r] = typeof o === "bigint" ? o - 1n : o - 1; pc += 3;',
  );
  add(Op.THROW, 'throw s[c[pc+1]];');
  add(Op.OBJ_NEW, 's[c[pc+1]] = {}; pc += 2;');
  add(Op.OBJ_SPREAD, '_cp(s[c[pc+1]], s[c[pc+2]]); pc += 3;');
  add(
    Op.ARR_NEW,
    'const n = c[pc+2], st = c[pc+3], a = []; for (let i = 0; i < n; i++) a.push(s[st + i]); s[c[pc+1]] = a; pc += 4;',
  );
  add(Op.ARR_PUSH, 's[c[pc+1]].push(s[c[pc+2]]); pc += 3;');
  add(
    Op.GET_PROP,
    'const t = s[c[pc+2]], ky = s[c[pc+3]]; if (t == null) throw new TypeError("Cannot read properties of " + String(t)); s[c[pc+1]] = t[ky]; pc += 4;',
  );
  add(
    Op.SET_PROP,
    'const t = s[c[pc+1]], ky = s[c[pc+2]]; if (!Reflect.set(t, ky, s[c[pc+3]]) && c[pc+4]) throw new TypeError("Cannot assign to read only property"); pc += 5;',
  );
  add(
    Op.DEL_PROP,
    'const t = s[c[pc+2]], ky = s[c[pc+3]]; if (t == null) throw new TypeError("Cannot convert undefined or null to object"); const ok = Reflect.deleteProperty(Object(t), ky); if (!ok && c[pc+4]) throw new TypeError("Cannot delete property"); s[c[pc+1]] = ok; pc += 5;',
  );
  add(Op.IN, 's[c[pc+1]] = Reflect.has(s[c[pc+3]], s[c[pc+2]]); pc += 4;');
}

/** Builds every handler body in ISA order; callers filter and label it. */
export function buildOpcodeArmMap(
  features: RuntimeFeatures,
  mba?: MbaOptions,
  hops?: AsyncHopPolicy,
  fiber?: FiberPolicy,
  perCall?: boolean,
  synthesis?: SynthesisOptions,
): Map<number, string> {
  const arms = new Map<number, string>();
  const add: Add = (opcode, body) => {
    if (!arms.has(opcode)) arms.set(opcode, body);
  };
  emitArithmetic(add, mba, perCall, synthesis);
  emitControlFlow(add, features, hops, fiber);
  emitCalls(add, features);
  emitCells(add);
  emitClasses(add, features, perCall);
  emitFrames(add, features, hops, perCall);
  emitAnyValues(add, features, perCall);
  return arms;
}

/** Wraps one handler body into a labelled `case` arm. */
export function formatOpcodeArm(opcode: number, body: string): string {
  return `case ${String(opcode)}: { ${body} break; }`;
}

/** Builds only the arms this program needs (handler tree-shaking). */
export function buildOpcodeCases(
  used: ReadonlySet<number>,
  features: RuntimeFeatures,
  mba?: MbaOptions,
  hops?: AsyncHopPolicy,
  fiber?: FiberPolicy,
  perCall?: boolean,
  synthesis?: SynthesisOptions,
): string[] {
  const arms: string[] = [];
  for (const [opcode, body] of buildOpcodeArmMap(
    features,
    mba,
    hops,
    fiber,
    perCall,
    synthesis,
  )) {
    if (used.has(opcode)) arms.push(formatOpcodeArm(opcode, body));
  }
  return arms;
}
