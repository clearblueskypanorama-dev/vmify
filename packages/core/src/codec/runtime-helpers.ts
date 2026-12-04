import type { JsExpr, JsStmt, SymId } from '../js-ast/nodes.js';
import type { StringBlindingMode } from '../pack/blind.js';
import { deriveSubSeed } from '../mutation/seed.js';
import type { FiberPolicy, PerCallPolicy } from '../runtime/types.js';

/**
 * Runtime prelude helpers (`V2-3b-1`).
 *
 * These builders return hygienic `JsStmt` trees for the helpers the register
 * dispatcher calls. They are the v2 replacements for `runtime/emit/prelude.ts`
 * and are emitted through the JsAst printer, not string concatenation.
 */

export interface RuntimeHelperSymbols {
  readonly [name: string]: SymId;
}

export interface RuntimeHelperBuild {
  readonly symbols: RuntimeHelperSymbols;
  readonly stmts: readonly JsStmt[];
}

const global = (name: string): JsExpr => ({ kind: 'global', name });
const id = (sym: SymId): JsExpr => ({ kind: 'id', sym });
const lit = (value: string | number | boolean | null | bigint | undefined): JsExpr => ({
  kind: 'lit',
  value,
});
const bin = (op: string, left: JsExpr, right: JsExpr): JsExpr => ({
  kind: 'bin',
  op,
  left,
  right,
});
const un = (op: '!' | '~' | '+' | '-' | 'typeof' | 'void', arg: JsExpr): JsExpr => ({
  kind: 'unary',
  op,
  arg,
});
const cond = (test: JsExpr, cons: JsExpr, alt: JsExpr): JsExpr => ({
  kind: 'cond',
  test,
  cons,
  alt,
});
const call = (callee: JsExpr, args: readonly JsExpr[]): JsExpr => ({
  kind: 'call',
  callee,
  args,
});
const prop = (obj: JsExpr, name: string): JsExpr => ({ kind: 'raw_prop', obj, prop: name });
const index = (obj: JsExpr, key: JsExpr): JsExpr => ({ kind: 'index', obj, index: key });
const array = (elements: readonly JsExpr[]): JsExpr => ({ kind: 'array', elements });
const object = (props: readonly { key: string; value: JsExpr }[]): JsExpr => ({
  kind: 'object',
  props,
});
const assign = (target: JsExpr, value: JsExpr): JsExpr => ({
  kind: 'assign',
  op: '=',
  target,
  value,
});
const fn = (params: readonly SymId[], body: readonly JsStmt[], isArrow = false): JsExpr => ({
  kind: 'fn',
  params,
  body,
  ...(isArrow ? { isArrow: true } : {}),
});
const expr = (value: JsExpr): JsStmt => ({ kind: 'expr', expr: value });
const decl = (
  sym: SymId,
  init: JsExpr | undefined,
  declKind: 'const' | 'let' = 'const',
): JsStmt =>
  init === undefined
    ? { kind: 'decl', declKind, bindings: [{ sym }] }
    : { kind: 'decl', declKind, bindings: [{ sym, init }] };
const ret = (arg?: JsExpr): JsStmt => (arg === undefined ? { kind: 'return' } : { kind: 'return', arg });
const throwStmt = (arg: JsExpr): JsStmt => ({ kind: 'throw', arg });
const ifStmt = (
  test: JsExpr,
  cons: readonly JsStmt[],
  alt?: readonly JsStmt[],
): JsStmt => ({ kind: 'if', test, cons, ...(alt === undefined ? {} : { alt }) });
const whileStmt = (test: JsExpr, body: readonly JsStmt[]): JsStmt => ({
  kind: 'while',
  test,
  body,
});
const forRange = (
  iter: SymId,
  init: JsExpr,
  test: JsExpr,
  step: JsExpr,
  body: readonly JsStmt[],
): JsStmt => ({ kind: 'for_range', iterSym: iter, init, test, step, body });
const block = (stmts: readonly JsStmt[]): JsStmt => ({ kind: 'block', stmts });
const callStmt = (callee: JsExpr, args: readonly JsExpr[]): JsStmt => expr(call(callee, args));
const newExpr = (callee: JsExpr, args: readonly JsExpr[]): JsExpr => ({
  kind: 'new',
  callee,
  args,
});
const assignStmt = (target: JsExpr, value: JsExpr): JsStmt => expr(assign(target, value));

function increment(sym: SymId): JsExpr {
  return assign(id(sym), bin('+', id(sym), lit(1)));
}

function isPrimitive(value: JsExpr): JsExpr {
  return bin(
    '||',
    bin('===', value, lit(null)),
    bin(
      '&&',
      bin('!==', un('typeof', value), lit('object')),
      bin('!==', un('typeof', value), lit('function')),
    ),
  );
}

export function buildTdzHelper(fresh: (hint?: string) => SymId): RuntimeHelperBuild {
  const T = fresh('T');
  return {
    symbols: { _T: T },
    stmts: [decl(T, call(global('Symbol'), []))],
  };
}

/** Re-lays values from one node's `π` into the target node's `π` (`V2-4b`). */
export function buildMeshHelpers(fresh: (hint?: string) => SymId): RuntimeHelperBuild {
  const mv = fresh('mv');
  const slots = fresh('s');
  const from = fresh('a');
  const to = fresh('b');
  const count = fresh('n');
  const out = fresh('o');
  const i = fresh('i');
  return {
    symbols: { _mv: mv },
    stmts: [
      decl(mv, fn([slots, from, to, count], [
        ifStmt(
          bin(
            '||',
            bin('===', id(from), un('void', lit(0))),
            bin(
              '||',
              bin('===', id(to), un('void', lit(0))),
              bin('===', id(from), id(to)),
            ),
          ),
          [ret(id(slots))],
        ),
        decl(out, newExpr(global('Array'), [id(count)])),
        forRange(i, lit(0), bin('<', id(i), id(count)), increment(i), [
          expr(assign(
            index(id(out), index(id(to), id(i))),
            index(id(slots), index(id(from), id(i))),
          )),
        ]),
        ret(id(out)),
      ])),
    ],
  };
}

export interface ClosureHelperDeps {
  readonly P: SymId;
  readonly mf: SymId;
  readonly dr: SymId;
  readonly sa: SymId;
}

export function buildClosureHelpers(
  fresh: (hint?: string) => SymId,
  deps: ClosureHelperDeps,
): RuntimeHelperBuild {
  const M = fresh('M');
  const gm = fresh('gm');
  const cc = fresh('cc');
  const v = fresh('v');
  const ctx = fresh('ctx');
  const fnId = fresh('id');
  const cells = fresh('cells');
  const tv = fresh('tv');
  const hm = fresh('hm');
  const m = fresh('m');
  const f = fresh('f');
  const a = fresh('a');
  const fnSym = fresh('fn');
  const ct = fresh('ct');
  const o = fresh('o');
  const slice = prop(prop(prop(global('Array'), 'prototype'), 'slice'), 'call');

  const ccBody: JsStmt[] = [
    decl(m, object([
      { key: 'id', value: id(fnId) },
      { key: 'cells', value: id(cells) },
      { key: 'tv', value: id(tv) },
      { key: 'hm', value: id(hm) },
      { key: 'ctx', value: id(ctx) },
    ])),
    decl(
      f,
      fn([], [
        decl(a, call(slice, [global('arguments')])),
        ifStmt(bin('instanceof', global('this'), id(f)), [
          throwStmt(
            newExpr(global('TypeError'), [
              lit('constructing virtualized functions is not supported yet'),
            ]),
          ),
        ]),
        decl(fnSym, index(id(deps.P), prop(id(m), 'id'))),
        decl(ct, cond(prop(id(fnSym), 'w'), prop(id(m), 'tv'), global('this'))),
        ifStmt(prop(id(fnSym), 'a'), [
          ret(
            call(id(deps.sa), [
              prop(id(m), 'ctx'),
              prop(id(m), 'id'),
              id(a),
              prop(id(m), 'cells'),
              id(ct),
              prop(id(m), 'hm'),
            ]),
          ),
        ]),
        decl(o, call(id(deps.dr), [
          prop(id(m), 'ctx'),
          object([
            {
              key: 'fs',
              value: array([
                call(id(deps.mf), [
                  prop(id(m), 'id'),
                  id(a),
                  lit(-1),
                  id(ct),
                  prop(id(m), 'cells'),
                  un('void', lit(0)),
                  prop(id(m), 'hm'),
                ]),
              ]),
            },
            { key: 'cap', value: lit(null) },
          ]),
        ])),
        ret(prop(id(o), 'v')),
      ]),
    ),
    callStmt(prop(id(M), 'set'), [id(f), id(m)]),
    ret(id(f)),
  ];

  return {
    symbols: { _M: M, _gm: gm, _cc: cc },
    stmts: [
      decl(M, newExpr(global('WeakMap'), [])),
      decl(
        gm,
        fn([v], [
          ret(
            cond(
              bin('===', un('typeof', id(v)), lit('function')),
              call(prop(id(M), 'get'), [id(v)]),
              un('void', lit(0)),
            ),
          ),
        ], true),
      ),
      decl(cc, fn([ctx, fnId, cells, tv, hm], ccBody)),
    ],
  };
}

export function buildArgsHelpers(fresh: (hint?: string) => SymId): RuntimeHelperBuild {
  const ca = fresh('ca');
  const cp = fresh('cp');
  const ar = fresh('ar');
  const or = fresh('or');
  const a = fresh('a');
  const r = fresh('r');
  const i = fresh('i');
  const s = fresh('s');
  const st = fresh('st');
  const len = fresh('len');
  const rl = fresh('rl');
  const o = fresh('o');
  const f = fresh('f');
  const k = fresh('k');
  const d = fresh('d');
  const ex = fresh('ex');
  const set = fresh('set');
  const b = fresh('b');
  const keys = fresh('keys');
  const ps = fresh('ps');
  const descriptor = (value: JsExpr, enumerable: boolean, writable: boolean, configurable: boolean): JsExpr =>
    object([
      { key: 'value', value },
      { key: 'writable', value: lit(writable) },
      { key: 'enumerable', value: lit(enumerable) },
      { key: 'configurable', value: lit(configurable) },
    ]);
  const define = (target: JsExpr, key: JsExpr | string, descriptorExpr: JsExpr): JsStmt =>
    callStmt(prop(global('Object'), 'defineProperty'), [
      target,
      typeof key === 'string' ? lit(key) : key,
      descriptorExpr,
    ]);

  const caBody: JsStmt[] = [
    decl(r, object([])),
    forRange(i, lit(0), bin('<', id(i), prop(id(a), 'length')), increment(i), [
      define(id(r), call(global('String'), [id(i)]), descriptor(
        index(id(a), id(i)),
        true,
        true,
        true,
      )),
    ]),
    define(id(r), 'length', descriptor(prop(id(a), 'length'), false, true, true)),
    define(
      id(r),
      prop(global('Symbol'), 'iterator'),
      descriptor(prop(prop(global('Array'), 'prototype'), 'values'), false, true, true),
    ),
    decl(
      ps,
      fn([], [
        throwStmt(
          newExpr(global('TypeError'), [
            lit("'caller', 'callee', and 'arguments' properties may not be accessed on strict mode functions"),
          ]),
        ),
      ], true),
    ),
    define(id(r), 'callee', object([
      { key: 'get', value: id(ps) },
      { key: 'set', value: id(ps) },
      { key: 'enumerable', value: lit(false) },
      { key: 'configurable', value: lit(false) },
    ])),
    ret(id(r)),
  ];

  // `_cp` needs the target symbol.
  const target = fresh('t');

  const cpStatements: JsStmt[] = [
    ifStmt(bin('==', id(s), lit(null)), [ret()]),
    decl(f, call(global('Object'), [id(s)])),
    decl(keys, call(prop(global('Reflect'), 'ownKeys'), [id(f)])),
    forRange(i, lit(0), bin('<', id(i), prop(id(keys), 'length')), increment(i), [
      decl(k, index(id(keys), id(i))),
      decl(d, call(prop(global('Object'), 'getOwnPropertyDescriptor'), [id(f), id(k)])),
      ifStmt(bin('&&', id(d), prop(id(d), 'enumerable')), [
        define(id(target), id(k), descriptor(index(id(f), id(k)), true, true, true)),
      ]),
    ]),
  ];

  const arStatements: JsStmt[] = [
    ifStmt(bin('==', id(s), lit(null)), [
      throwStmt(newExpr(global('TypeError'), [lit('Cannot destructure null or undefined')])),
    ]),
    decl(rl, prop(id(s), 'length')),
    decl(len, cond(
      bin('===', un('typeof', id(rl)), lit('number')),
      call(prop(global('Math'), 'max'), [lit(0), call(prop(global('Math'), 'floor'), [id(rl)])]),
      lit(0),
    )),
    decl(o, array([])),
    forRange(i, id(st), bin('<', id(i), id(len)), increment(i), [
      callStmt(prop(id(o), 'push'), [index(id(s), id(i))]),
    ]),
    ret(id(o)),
  ];

  const orStatements: JsStmt[] = [
    ifStmt(bin('==', id(s), lit(null)), [
      throwStmt(newExpr(global('TypeError'), [lit('Cannot destructure null or undefined')])),
    ]),
    decl(set, newExpr(global('Set'), [])),
    forRange(i, lit(0), bin('<', id(i), prop(id(ex), 'length')), increment(i), [
      callStmt(prop(id(set), 'add'), [
        cond(
          bin('===', un('typeof', index(id(ex), id(i))), lit('symbol')),
          index(id(ex), id(i)),
          call(global('String'), [index(id(ex), id(i))]),
        ),
      ]),
    ]),
    decl(o, object([])),
    decl(b, call(global('Object'), [id(s)])),
    decl(keys, call(prop(global('Reflect'), 'ownKeys'), [id(b)])),
    forRange(i, lit(0), bin('<', id(i), prop(id(keys), 'length')), increment(i), [
      decl(k, index(id(keys), id(i))),
      ifStmt(call(prop(id(set), 'has'), [id(k)]), [{ kind: 'continue' }]),
      decl(d, call(prop(global('Object'), 'getOwnPropertyDescriptor'), [id(b), id(k)])),
      ifStmt(bin('&&', id(d), prop(id(d), 'enumerable')), [
        assignStmt(index(id(o), id(k)), index(id(b), id(k))),
      ]),
    ]),
    ret(id(o)),
  ];

  return {
    symbols: { _ca: ca, _cp: cp, _ar: ar, _or: or },
    stmts: [
      decl(ca, fn([a], caBody)),
      decl(cp, fn([target, s], cpStatements)),
      decl(ar, fn([s, st], arStatements)),
      decl(or, fn([s, ex], orStatements)),
    ],
  };
}

export function buildNumericHelpers(fresh: (hint?: string) => SymId): RuntimeHelperBuild {
  const tp = fresh('tp');
  const tn = fresh('tn');
  const sn = fresh('sn');
  const v = fresh('v');
  const d = fresh('d');
  const ex = fresh('ex');
  const r = fresh('r');
  const n = fresh('n');
  const i = fresh('i');
  const names = fresh('names');
  const p = fresh('p');

  const tpBody: JsStmt[] = [
    ifStmt(isPrimitive(id(v)), [ret(id(v))]),
    decl(ex, index(id(v), prop(global('Symbol'), 'toPrimitive'))),
    ifStmt(bin('===', un('typeof', id(ex)), lit('function')), [
      decl(r, call(prop(id(ex), 'call'), [id(v), lit('number')])),
      ifStmt(isPrimitive(id(r)), [ret(id(r))]),
      throwStmt(newExpr(global('TypeError'), [lit('Cannot convert object to primitive value')])),
    ]),
    decl(names, array([lit('valueOf'), lit('toString')])),
    forRange(i, lit(0), bin('<', id(i), prop(id(names), 'length')), increment(i), [
      decl(n, index(id(v), index(id(names), id(i)))),
      ifStmt(bin('===', un('typeof', id(n)), lit('function')), [
        decl(r, call(prop(id(n), 'call'), [id(v)])),
        ifStmt(isPrimitive(id(r)), [ret(id(r))]),
      ]),
    ]),
    throwStmt(newExpr(global('TypeError'), [lit('Cannot convert object to primitive value')])),
  ];

  return {
    symbols: { _tp: tp, _tn: tn, _sn: sn },
    stmts: [
      decl(tp, fn([v], tpBody)),
      decl(
        tn,
        fn([v], [
          decl(p, call(id(tp), [id(v)])),
          ret(cond(
            bin('===', un('typeof', id(p)), lit('bigint')),
            id(p),
            call(global('Number'), [id(p)]),
          )),
        ]),
      ),
      decl(
        sn,
        fn([v, d], [
          decl(n, call(id(tn), [id(v)])),
          ret(cond(
            bin('===', un('typeof', id(n)), lit('bigint')),
            bin('+', id(n), call(global('BigInt'), [id(d)])),
            bin('+', id(n), id(d)),
          )),
        ]),
      ),
    ],
  };
}

export interface GlobalHelperDeps {
  /** Selective `env` bridge: writes to captured `const` throw like strict code. */
  readonly envBridge?: boolean;
}

export function buildGlobalHelpers(
  fresh: (hint?: string) => SymId,
  deps: GlobalHelperDeps = {},
): RuntimeHelperBuild {
  const has = fresh('has');
  const lg = fresh('lg');
  const sg = fresh('sg');
  const tg = fresh('tg');
  const ctx = fresh('ctx');
  const n = fresh('n');
  const v = fresh('v');
  const st = fresh('st');
  const hasEnv = (): JsExpr => bin('&&', prop(id(ctx), 'env'), call(prop(id(has), 'call'), [prop(id(ctx), 'env'), id(n)]));
  const envWrite =
    deps.envBridge === true
      ? throwStmt(newExpr(global('TypeError'), [lit('Assignment to constant variable.')]))
      : null;

  return {
    symbols: { _has: has, _lg: lg, _sg: sg, _tg: tg },
    stmts: [
      decl(has, prop(prop(global('Object'), 'prototype'), 'hasOwnProperty')),
      decl(lg, fn([ctx, n], [
        ifStmt(hasEnv(), [ret(index(prop(id(ctx), 'env'), id(n)))]),
        ifStmt(un('!', bin('in', id(n), global('globalThis'))), [
          throwStmt(newExpr(global('ReferenceError'), [bin('+', id(n), lit(' is not defined'))])),
        ]),
        ret(index(global('globalThis'), id(n))),
      ])),
      decl(sg, fn([ctx, n, v, st], [
        ifStmt(hasEnv(), [
          ifStmt(
            envWrite === null
              ? bin(
                  '&&',
                  un('!', call(prop(global('Reflect'), 'set'), [prop(id(ctx), 'env'), id(n), id(v)])),
                  id(st),
                )
              : un('!', call(prop(global('Reflect'), 'set'), [prop(id(ctx), 'env'), id(n), id(v)])),
            [
              envWrite ??
                throwStmt(
                  newExpr(global('TypeError'), [lit('Cannot assign to read only property')]),
                ),
            ],
          ),
          ret(),
        ]),
        ifStmt(un('!', bin('in', id(n), global('globalThis'))), [
          ifStmt(id(st), [
            throwStmt(newExpr(global('ReferenceError'), [bin('+', id(n), lit(' is not defined'))])),
          ]),
          callStmt(prop(global('Reflect'), 'defineProperty'), [
            global('globalThis'),
            id(n),
            object([
              { key: 'value', value: id(v) },
              { key: 'writable', value: lit(true) },
              { key: 'enumerable', value: lit(true) },
              { key: 'configurable', value: lit(true) },
            ]),
          ]),
        ], [
          ifStmt(
            bin('&&', un('!', call(prop(global('Reflect'), 'set'), [global('globalThis'), id(n), id(v)])), id(st)),
            [throwStmt(newExpr(global('TypeError'), [lit('Cannot assign to read only property')]))],
          ),
        ]),
      ])),
      decl(tg, fn([ctx, n], [
        ifStmt(hasEnv(), [ret(un('typeof', index(prop(id(ctx), 'env'), id(n))))]),
        ret(cond(
          bin('in', id(n), global('globalThis')),
          un('typeof', index(global('globalThis'), id(n))),
          lit('undefined'),
        )),
      ])),
    ],
  };
}

export interface HandlerHelperOptions {
  /** Mesh functions keep block/handler tables on each node (`V2-4b`). */
  readonly mesh?: boolean;
}

export function buildHandlerHelpers(
  fresh: (hint?: string) => SymId,
  options: HandlerHelperOptions = {},
): RuntimeHelperBuild {
  const mesh = options.mesh === true;
  const bi = fresh('bi');
  const ha = fresh('ha');
  const fnp = fresh('fn');
  const nd = mesh ? fresh('nd') : undefined;
  const nn = mesh ? fresh('nn') : undefined;
  const pc = fresh('pc');
  const bid = fresh('bid');
  const bs = fresh('bs');
  const lo = fresh('lo');
  const hi = fresh('hi');
  const mid = fresh('m');
  const found = fresh('f');
  const hs = fresh('hs');
  const best = fresh('best');
  const bestSpan = fresh('bestSpan');
  const i = fresh('i');
  const h = fresh('h');
  const sp = fresh('sp');

  return {
    symbols: { _bi: bi, _ha: ha },
    stmts: [
      decl(bi, fn(mesh ? [fnp, nd!, pc] : [fnp, pc], [
        ...(mesh
          ? [
              decl(
                nn!,
                bin('&&', prop(id(fnp), 'n'), index(prop(id(fnp), 'n'), id(nd!))),
              ),
            ]
          : []),
        decl(bs, mesh ? cond(id(nn!), prop(id(nn!), 'b'), prop(id(fnp), 'b')) : prop(id(fnp), 'b')),
        ifStmt(bin('||', un('!', id(bs)), un('!', prop(id(bs), 'length'))), [ret(un('void', lit(0)))]),
        decl(lo, lit(0), 'let'),
        decl(hi, bin('-', prop(id(bs), 'length'), lit(1)), 'let'),
        decl(found, un('void', lit(0)), 'let'),
        whileStmt(bin('<=', id(lo), id(hi)), [
          decl(mid, bin('>>', bin('+', id(lo), id(hi)), lit(1))),
          ifStmt(bin('<=', index(index(id(bs), id(mid)), lit(1)), id(pc)), [
            assignStmt(id(found), index(index(id(bs), id(mid)), lit(0))),
            assignStmt(id(lo), bin('+', id(mid), lit(1))),
          ], [assignStmt(id(hi), bin('-', id(mid), lit(1)))]),
        ]),
        ret(id(found)),
      ])),
      decl(ha, fn(mesh ? [fnp, nd!, bid] : [fnp, bid], [
        ...(mesh
          ? [
              decl(
                nn!,
                bin('&&', prop(id(fnp), 'n'), index(prop(id(fnp), 'n'), id(nd!))),
              ),
            ]
          : []),
        decl(hs, mesh ? cond(id(nn!), prop(id(nn!), 'h'), prop(id(fnp), 'h')) : prop(id(fnp), 'h')),
        ifStmt(un('!', id(hs)), [ret(un('void', lit(0)))]),
        decl(best, un('void', lit(0)), 'let'),
        decl(bestSpan, global('Infinity'), 'let'),
        forRange(i, lit(0), bin('<', id(i), prop(id(hs), 'length')), increment(i), [
          decl(h, index(id(hs), id(i))),
          ifStmt(bin('||', bin('<', id(bid), index(id(h), lit(0))), bin('>', id(bid), index(id(h), lit(1)))), [
            { kind: 'continue' },
          ]),
          decl(sp, bin('-', index(id(h), lit(1)), index(id(h), lit(0)))),
          ifStmt(bin('||', bin('===', id(best), un('void', lit(0))), bin('<', id(sp), id(bestSpan))), [
            assignStmt(id(best), id(h)),
            assignStmt(id(bestSpan), id(sp)),
          ]),
        ]),
        ret(id(best)),
      ])),
    ],
  };
}

export function buildClassHelpers(fresh: (hint?: string) => SymId): RuntimeHelperBuild {
  const VC = fresh('VC');
  const Cls = fresh('Cls');
  const ic = fresh('ic');
  const sb = fresh('sb');
  const ctor = fresh('ctor');
  const name = fresh('name');
  const parent = fresh('parent');
  const p = fresh('p');
  const v = fresh('v');
  const hm = fresh('hm');
  const b = fresh('b');
  const thisExpr = global('this');
  const define = (
    target: JsExpr,
    key: string,
    value: JsExpr,
    flags: { writable: boolean; enumerable: boolean; configurable: boolean },
  ): JsStmt =>
    callStmt(prop(global('Object'), 'defineProperty'), [
      target,
      lit(key),
      object([
        { key: 'value', value },
        { key: 'writable', value: lit(flags.writable) },
        { key: 'enumerable', value: lit(flags.enumerable) },
        { key: 'configurable', value: lit(flags.configurable) },
      ]),
    ]);

  const clsBody: JsStmt[] = [
    ifStmt(bin('===', id(parent), un('void', lit(0))), [assignStmt(id(parent), lit(null))]),
    assignStmt(prop(thisExpr, 'ctor'), id(ctor)),
    assignStmt(prop(thisExpr, 'name'), id(name)),
    assignStmt(prop(thisExpr, 'parent'), id(parent)),
    callStmt(prop(id(VC), 'add'), [thisExpr]),
    decl(p, object([])),
    ifStmt(bin('!==', id(parent), lit(null)), [
      callStmt(prop(global('Object'), 'setPrototypeOf'), [id(p), prop(id(parent), 'prototype')]),
    ]),
    define(id(p), 'constructor', thisExpr, {
      writable: true,
      enumerable: false,
      configurable: true,
    }),
    assignStmt(prop(thisExpr, 'prototype'), id(p)),
    ifStmt(bin('!==', id(parent), lit(null)), [
      callStmt(prop(global('Object'), 'setPrototypeOf'), [thisExpr, id(parent)]),
    ]),
  ];

  return {
    symbols: { _VC: VC, _Cls: Cls, _ic: ic, _sb: sb },
    stmts: [
      decl(VC, newExpr(global('WeakSet'), [])),
      decl(Cls, fn([ctor, name, parent], clsBody)),
      decl(ic, fn([v], [
        ret(bin(
          '&&',
          bin('===', un('typeof', id(v)), lit('object')),
          bin('&&', bin('!==', id(v), lit(null)), call(prop(id(VC), 'has'), [id(v)])),
        )),
      ], true)),
      decl(sb, fn([hm], [
        ifStmt(bin('==', id(hm), lit(null)), [
          throwStmt(newExpr(global('TypeError'), [lit("'super' keyword unexpected here")])),
        ]),
        decl(b, call(prop(global('Object'), 'getPrototypeOf'), [id(hm)])),
        ret(cond(
          bin(
            '&&',
            call(id(ic), [id(hm)]),
            bin('===', id(b), prop(id(Cls), 'prototype')),
          ),
          prop(global('Function'), 'prototype'),
          id(b),
        )),
      ])),
    ],
  };
}

// ---------------------------------------------------------------------------
// Shared micro helpers (`V2-7b`, handoff §5.4).
//
// These builders are the single source for the runtime loops that used to be
// copied into `runtime/codegen/*`. A builder is either emitted once per bundle
// (`_mx`) or expanded inline where the consumer owns the surrounding function.
// The text is parameterised so a caller can keep its original layout and avoid
// needless byte churn.
// ---------------------------------------------------------------------------

/** FNV-1a 32-bit offset basis and prime (`INV-C1`, node pool, per-call). */
export const FNV_OFFSET_BASIS = 2166136261;
export const FNV_PRIME = 16777619;

/** One FNV-1a fold over a 32-bit word, as a JS expression. */
export function fnv1aMixExpr(h: string, value: string): string {
  return `Math.imul((${h} ^ (${value} >>> 0)) >>> 0, ${String(FNV_PRIME)}) >>> 0`;
}

/** `const _mx = (h, v) => ...`; the emitter declares it once per bundle. */
export function emitFnv1aMixHelper(name = '_mx'): string[] {
  return [`  const ${name} = (h, v) => ${fnv1aMixExpr('h', 'v')};`];
}

/** Base64 text to bytes, accumulating eight-bit groups from six-bit digits. */
export function emitBase64DecodeLines(
  indent: string,
  source: string,
  target: string,
): string[] {
  return [
    `${indent}const ${target} = []; let v = 0, nb = 0;`,
    `${indent}for (let i = 0; i < ${source}.length; i++) {`,
    `${indent}  const c = ${source}.charCodeAt(i);`,
    `${indent}  if (c === 61) break;`,
    `${indent}  const d = c >= 65 && c <= 90 ? c - 65 : c >= 97 && c <= 122 ? c - 71 : c >= 48 && c <= 57 ? c + 4 : c === 43 ? 62 : 63;`,
    `${indent}  v = ((v << 6) | d) & 0xffffff; nb += 6;`,
    `${indent}  if (nb >= 8) { nb -= 8; ${target}.push((v >> nb) & 255); }`,
    `${indent}}`,
  ];
}

/** In-place xorshift32 byte mask; sealing and unsealing are the same XOR. */
export function emitXorKeystreamLines(
  indent: string,
  target: string,
  key: string,
  fallback: string,
): string[] {
  return [
    `${indent}let st = (${key} >>> 0) || ${fallback};`,
    `${indent}for (let i = 0; i < ${target}.length; i++) {`,
    `${indent}  st ^= st << 13; st ^= st >>> 17; st ^= st << 5; st >>>= 0;`,
    `${indent}  ${target}[i] ^= st & 255;`,
    `${indent}}`,
  ];
}

/** UTF-16 / WTF-8 byte decode as statements, without the final `return`. */
export function emitStringDecodeToLines(
  indent: string,
  bytes: string,
  mode: StringBlindingMode,
  out = 'o',
  counter = 'i',
): string[] {
  if (mode === 'utf16') {
    return [
      `${indent}let ${out} = "";`,
      `${indent}for (let ${counter} = 0; ${counter} + 1 < ${bytes}.length; ${counter} += 2) ${out} += String.fromCharCode(${bytes}[${counter}] | (${bytes}[${counter} + 1] << 8));`,
    ];
  }
  return [
    `${indent}let ${out} = "", ${counter} = 0;`,
    `${indent}while (${counter} < ${bytes}.length) {`,
    `${indent}  const f = ${bytes}[${counter}++];`,
    `${indent}  if (f < 128) ${out} += String.fromCharCode(f);`,
    `${indent}  else if ((f & 224) === 192) ${out} += String.fromCharCode(((f & 31) << 6) | (${bytes}[${counter}++] & 63));`,
    `${indent}  else ${out} += String.fromCharCode(((f & 15) << 12) | ((${bytes}[${counter}++] & 63) << 6) | (${bytes}[${counter}++] & 63));`,
    `${indent}}`,
  ];
}

/** Byte decode plus the `return` statement. */
export function emitStringDecodeLines(
  indent: string,
  bytes: string,
  mode: StringBlindingMode,
  out = 'o',
  counter = 'i',
): string[] {
  return [
    ...emitStringDecodeToLines(indent, bytes, mode, out, counter),
    `${indent}return ${out};`,
  ];
}

/** FNV-1a fold over a function's chaos edge table (`integrity`, `nodePool`). */
export function emitChaosEdgeFoldLines(
  indent: string,
  hVar: string,
  tableExpr: string,
  mix: string,
): string[] {
  return [
    `${indent}const x = ${tableExpr};`,
    `${indent}if (x !== void 0) {`,
    `${indent}  ${hVar} = ${mix}(${hVar}, x.length);`,
    `${indent}  for (let e = 0; e < x.length; e++) {`,
    `${indent}    const ed = x[e];`,
    `${indent}    ${hVar} = ${mix}(${hVar}, ed.length);`,
    `${indent}    for (let j = 0; j < ed.length; j++) {`,
    `${indent}      const hp = ed[j];`,
    `${indent}      ${hVar} = ${mix}(${hVar}, hp[0]);`,
    `${indent}      ${hVar} = ${mix}(${hVar}, hp[1]);`,
    `${indent}      ${hVar} = ${mix}(${hVar}, hp[2].length);`,
    `${indent}      for (let b = 0; b < hp[2].length; b++) ${hVar} = ${mix}(${hVar}, hp[2][b]);`,
    `${indent}    }`,
    `${indent}  }`,
    `${indent}}`,
  ];
}

/** Fixed-point scale for the emitted fiber slice ratio (16.16). */
const FIBER_RATIO_SCALE = 0x10000;

/**
 * Cooperative fiber scheduler (`V2-7c-2`). This used to be a raw string
 * emitter; it is now a `RuntimeHelperDef` so the dispatch arms can reference
 * the symbol through the helper map and tree-shake it with the rest.
 */
export function buildFiberHelper(
  fresh: (hint?: string) => SymId,
  policy: FiberPolicy,
): RuntimeHelperBuild {
  const seed = deriveSubSeed(policy.seed >>> 0, 'fiber');
  const ratioQ = Math.min(
    FIBER_RATIO_SCALE,
    Math.max(0, Math.round(policy.ratio * FIBER_RATIO_SCALE)),
  );
  const fb = fresh('fb');
  const fq = fresh('fq');
  const fk = fresh('fk');
  const fs = fresh('fs');
  const ex = fresh('ex');
  const n = fresh('n');
  const st = fresh('st');
  const m = fresh('m');
  const t = fresh('t');
  const d = fresh('d');
  const k = fresh('k');
  const r = fresh('r');
  const i = fresh('i');
  const j = fresh('j');
  const slots = (): JsExpr => prop(id(st), 's');
  const slotIndex = (): JsExpr => bin('&', bin('>>>', id(k), lit(0)), lit(15));
  const assignOp = (
    op: '=' | '+=' | '-=' | '|=' | '^=',
    target: JsExpr,
    value: JsExpr,
  ): JsStmt => ({ kind: 'expr', expr: { kind: 'assign', op, target, value } });

  const init = object([
    { key: 'a', value: lit(0) },
    { key: 'm', value: lit(0) },
    { key: 'd', value: lit(0) },
    { key: 'n', value: lit(0) },
    { key: 'k', value: id(fk) },
    { key: 'r', value: bin('|', bin('^', id(fk), lit(0x9e3779b9)), lit(0)) },
    { key: 's', value: newExpr(global('Int32Array'), [lit(16)]) },
  ]);

  const body: JsStmt[] = [
    decl(st, bin('||', prop(id(ex), 'f'), assign(prop(id(ex), 'f'), init))),
    assignOp('+=', prop(id(st), 'a'), id(n)),
    decl(m, bin('||', bin('>>', id(fb), lit(5)), lit(1))),
    decl(
      t,
      cond(
        bin('===', id(fq), lit(0)),
        prop(id(st), 'd'),
        call(prop(global('Math'), 'floor'), [
          bin('/', bin('*', prop(id(st), 'a'), id(fq)), lit(65536)),
        ]),
      ),
      'let',
    ),
    decl(d, bin('-', id(t), prop(id(st), 'd')), 'let'),
    ifStmt(bin('<', id(d), lit(0)), [assignOp('=', id(d), lit(0))]),
    ifStmt(bin('>', id(d), id(fb)), [assignOp('=', id(d), id(fb))]),
    decl(k, prop(id(st), 'k'), 'let'),
    forRange(i, lit(0), bin('<', id(i), id(m)), increment(i), [
      assignOp('^=', id(k), bin('>>>', id(k), lit(15))),
      assignOp('=', id(k), call(prop(global('Math'), 'imul'), [id(k), lit(0x2c1b3c6d)])),
      assignOp('^=', id(k), bin('>>>', id(k), lit(12))),
      assignOp('^=', index(slots(), slotIndex()), id(k)),
    ]),
    assignOp('=', prop(id(st), 'k'), id(k)),
    decl(r, prop(id(st), 'r'), 'let'),
    forRange(i, lit(0), bin('<', id(i), id(d)), increment(i), [
      assignOp(
        '=',
        id(r),
        bin('|', bin('+', call(prop(global('Math'), 'imul'), [id(r), lit(1664525)]), lit(1013904223)), lit(0)),
      ),
      decl(j, bin('&', bin('>>>', id(r), lit(28)), lit(15))),
      assignOp(
        '=',
        index(slots(), id(j)),
        bin('|', bin('+', index(slots(), id(j)), bin('^', id(r), bin('>>>', id(r), lit(13)))), lit(0)),
      ),
    ]),
    assignOp('=', prop(id(st), 'r'), id(r)),
    assignOp('+=', prop(id(st), 'm'), id(m)),
    assignOp('+=', prop(id(st), 'd'), id(d)),
    assignOp('+=', prop(id(st), 'n'), lit(1)),
    ret(id(fb)),
  ];

  return {
    symbols: { _fs: fs },
    stmts: [
      decl(fb, lit(policy.budget)),
      decl(fq, lit(ratioQ)),
      decl(fk, lit(seed | 0)),
      decl(fs, fn([ex, n], body)),
    ],
  };
}

const SYNTH_TARGETS = ['ADD_I32', 'SUB_I32', 'BIT_XOR'] as const;
const SYNTH_PROPS = ['a', 's', 'x'] as const;
const SYNTH_MASK_STEP = 131;

export interface SynthesisHelperOptions {
  readonly seed: number;
  /** Builds the guarded Int32 expression from the arrow's parameter symbols. */
  readonly expression: (
    op: 'ADD_I32' | 'SUB_I32' | 'BIT_XOR',
    left: JsExpr,
    right: JsExpr,
  ) => JsExpr;
  readonly print: (expr: JsExpr) => string;
  readonly nameOf: (sym: SymId) => string;
}

/**
 * Lv.2 handler synthesis (`V2-7c-2b`). The masked source is decoded once at
 * IIFE init; a blocked `new Function` falls back to the same static arrows.
 */
export function buildSynthesisHelper(
  fresh: (hint?: string) => SymId,
  options: SynthesisHelperOptions,
): RuntimeHelperBuild {
  const xSym = fresh('x');
  const ySym = fresh('y');
  const x = id(xSym);
  const y = id(ySym);
  const expressions = SYNTH_TARGETS.map((op) => options.expression(op, x, y));
  const arrows = expressions.map((expression) => fn([xSym, ySym], [ret(expression)]));
  const source = `return {${SYNTH_TARGETS.map(
    (_, index) =>
      `${SYNTH_PROPS[index]}:(${options.nameOf(xSym)},${options.nameOf(ySym)})=>${options.print(expressions[index]!)}`,
  ).join(',')}};`;
  const key = deriveSubSeed(options.seed, 'synthesis') >>> 0;
  const masked = Array.from(source, (char, index) =>
    (char.charCodeAt(0) ^ ((key + index * SYNTH_MASK_STEP) & 255)) & 255,
  );
  const SB = fresh('SB');
  const sf = fresh('sf');
  const sy = fresh('sy');
  const ss = fresh('ss');
  const o = fresh('o');
  const e = fresh('e');
  const i = fresh('i');
  const assignOp = (op: '+=' | '=', target: JsExpr, value: JsExpr): JsStmt => ({
    kind: 'expr',
    expr: { kind: 'assign', op, target, value },
  });
  const fallback = object([
    { key: 'a', value: arrows[0]! },
    { key: 's', value: arrows[1]! },
    { key: 'x', value: arrows[2]! },
    { key: 'm', value: lit('fallback-static') },
  ]);
  const body: JsStmt[] = [
    {
      kind: 'try',
      block: [
        decl(ss, lit(''), 'let'),
        forRange(i, lit(0), bin('<', id(i), prop(id(SB), 'length')), increment(i), [
          assignOp(
            '+=',
            id(ss),
            call(prop(global('String'), 'fromCharCode'), [
              bin(
                '^',
                index(id(SB), id(i)),
                bin(
                  '&',
                  bin('+', lit(key), bin('*', id(i), lit(SYNTH_MASK_STEP))),
                  lit(255),
                ),
              ),
            ]),
          ),
        ]),
        decl(o, call(newExpr(global('Function'), [id(ss)]), [])),
        ret(object([
          { key: 'a', value: prop(id(o), 'a') },
          { key: 's', value: prop(id(o), 's') },
          { key: 'x', value: prop(id(o), 'x') },
          { key: 'm', value: lit('synthesized') },
        ])),
      ],
      catchParam: e,
      catchBlock: [ret(fallback)],
    },
  ];
  return {
    symbols: { _sy: sy },
    stmts: [
      decl(SB, array(masked.map((value) => lit(value)))),
      decl(sf, fn([], body, true)),
      decl(sy, call(id(sf), [])),
    ],
  };
}

/**
 * Literal key-blinding decoder (`V2-7c-2b-2`). `_bs(s, ms)` turns the masked
 * base64 payload back into a string, or into a per-call record when the caller
 * asked for one.
 */
export function buildBlindHelper(
  fresh: (hint?: string) => SymId,
  mode: StringBlindingMode,
  perCall = false,
): RuntimeHelperBuild {
  const bs = fresh('bs');
  const s = fresh('s');
  const ms = fresh('ms');
  const b = fresh('b');
  const v = fresh('v');
  const nb = fresh('nb');
  const i = fresh('i');
  const c = fresh('c');
  const d = fresh('d');
  const st = fresh('st');
  const o = fresh('o');
  const f = fresh('f');
  const t1 = fresh('t1');
  const t2 = fresh('t2');
  const A = (
    op: '=' | '+=' | '-=' | '^=',
    target: JsExpr,
    value: JsExpr,
  ): JsStmt => ({ kind: 'expr', expr: { kind: 'assign', op, target, value } });
  const digit = cond(
    bin('&&', bin('>=', id(c), lit(65)), bin('<=', id(c), lit(90))),
    bin('-', id(c), lit(65)),
    cond(
      bin('&&', bin('>=', id(c), lit(97)), bin('<=', id(c), lit(122))),
      bin('-', id(c), lit(71)),
      cond(
        bin('&&', bin('>=', id(c), lit(48)), bin('<=', id(c), lit(57))),
        bin('+', id(c), lit(4)),
        cond(bin('===', id(c), lit(43)), lit(62), lit(63)),
      ),
    ),
  );
  const body: JsStmt[] = [
    decl(b, array([])),
    decl(v, lit(0), 'let'),
    decl(nb, lit(0), 'let'),
    forRange(i, lit(0), bin('<', id(i), prop(id(s), 'length')), increment(i), [
      decl(c, call(prop(id(s), 'charCodeAt'), [id(i)])),
      ifStmt(bin('===', id(c), lit(61)), [{ kind: 'break' }]),
      decl(d, digit),
      A('=', id(v), bin('&', bin('|', bin('<<', id(v), lit(6)), id(d)), lit(0xffffff))),
      A('+=', id(nb), lit(6)),
      ifStmt(bin('>=', id(nb), lit(8)), [
        A('-=', id(nb), lit(8)),
        expr(call(prop(id(b), 'push'), [bin('&', bin('>>', id(v), id(nb)), lit(255))])),
      ]),
    ]),
  ];

  if (perCall) {
    body.push(ret(object([
      { key: 'z', value: lit(1) },
      { key: 'm', value: bin('>>>', id(ms), lit(0)) },
      { key: 'b', value: newExpr(global('Uint8Array'), [id(b)]) },
    ])));
  } else {
    body.push(decl(st, bin('||', bin('>>>', id(ms), lit(0)), lit(0x6d2b79f5)), 'let'));
    body.push(forRange(i, lit(0), bin('<', id(i), prop(id(b), 'length')), increment(i), [
      A('^=', id(st), bin('<<', id(st), lit(13))),
      A('^=', id(st), bin('>>>', id(st), lit(17))),
      A('^=', id(st), bin('<<', id(st), lit(5))),
      A('=', id(st), bin('>>>', id(st), lit(0))),
      A('^=', index(id(b), id(i)), bin('&', id(st), lit(255))),
    ]));
    if (mode === 'utf16') {
      body.push(decl(o, lit(''), 'let'));
      body.push(forRange(
        i,
        lit(0),
        bin('<', bin('+', id(i), lit(1)), prop(id(b), 'length')),
        assign(id(i), bin('+', id(i), lit(2))),
        [
          A('+=', id(o), call(prop(global('String'), 'fromCharCode'), [
            bin('|', index(id(b), id(i)), bin('<<', index(id(b), bin('+', id(i), lit(1))), lit(8))),
          ])),
        ],
      ));
      body.push(ret(id(o)));
    } else {
      body.push(decl(o, lit(''), 'let'));
      body.push(decl(i, lit(0), 'let'));
      body.push(whileStmt(bin('<', id(i), prop(id(b), 'length')), [
        decl(f, index(id(b), id(i))),
        A('+=', id(i), lit(1)),
        ifStmt(bin('<', id(f), lit(128)), [
          A('+=', id(o), call(prop(global('String'), 'fromCharCode'), [id(f)])),
        ], [
          ifStmt(bin('===', bin('&', id(f), lit(224)), lit(192)), [
            decl(t1, index(id(b), id(i))),
            A('+=', id(i), lit(1)),
            A('+=', id(o), call(prop(global('String'), 'fromCharCode'), [
              bin('|', bin('<<', bin('&', id(f), lit(31)), lit(6)), bin('&', id(t1), lit(63))),
            ])),
          ], [
            decl(t1, index(id(b), id(i))),
            A('+=', id(i), lit(1)),
            decl(t2, index(id(b), id(i))),
            A('+=', id(i), lit(1)),
            A('+=', id(o), call(prop(global('String'), 'fromCharCode'), [
              bin(
                '|',
                bin('|', bin('<<', bin('&', id(f), lit(15)), lit(12)), bin('<<', bin('&', id(t1), lit(63)), lit(6))),
                bin('&', id(t2), lit(63)),
              ),
            ])),
          ]),
        ]),
      ]));
      body.push(ret(id(o)));
    }
  }

  return { symbols: { _bs: bs }, stmts: [decl(bs, fn([s, ms], body))] };
}

/**
 * Per-call LUT and epoch bookkeeping (`V2-7c-2b-3`). Mirrors
 * `runtime/percall.ts`: masked records in `f.k`, a frame-local LUT, and a
 * ref-counted epoch that wipes every registered LUT at zero.
 */
export function buildPerCallHelper(
  fresh: (hint?: string) => SymId,
  policy: PerCallPolicy,
): RuntimeHelperBuild {
  const EK = fresh('EK');
  const PS = fresh('PS');
  const EP = fresh('EP');
  const mx = fresh('mx');
  const km = fresh('km');
  const rv = fresh('rv');
  const ck = fresh('ck');
  const xl = fresh('xl');
  const h = fresh('h');
  const v = fresh('v');
  const a = fresh('a');
  const b = fresh('b');
  const c = fresh('c');
  const d = fresh('d');
  const A = (
    op: '=' | '+=' | '-=' | '^=',
    target: JsExpr,
    value: JsExpr,
  ): JsStmt => ({ kind: 'expr', expr: { kind: 'assign', op, target, value } });
  const literalList = (): JsExpr => prop(id(EP), 'l');

  const mxBody: JsStmt[] = [
    ret(bin('>>>', call(prop(global('Math'), 'imul'), [
      bin('>>>', bin('^', id(h), bin('>>>', id(v), lit(0))), lit(0)),
      lit(FNV_PRIME),
    ]), lit(0))),
  ];
  const kmBody: JsStmt[] = [
    ret(call(id(mx), [
      call(id(mx), [call(id(mx), [id(a), id(b)]), id(c)]),
      id(d),
    ])),
  ];

  const bytes = fresh('rb');
  const st = fresh('st');
  const i = fresh('i');
  const o = fresh('o');
  const f = fresh('f');
  const t1 = fresh('t1');
  const t2 = fresh('t2');
  const rvV = fresh('r');
  const rvBody: JsStmt[] = [
    decl(bytes, newExpr(global('Uint8Array'), [prop(id(rvV), 'b')])),
    decl(st, bin('||', bin('>>>', prop(id(rvV), 'm'), lit(0)), lit(0x6d2b79f5)), 'let'),
    forRange(i, lit(0), bin('<', id(i), prop(id(bytes), 'length')), increment(i), [
      A('^=', id(st), bin('<<', id(st), lit(13))),
      A('^=', id(st), bin('>>>', id(st), lit(17))),
      A('^=', id(st), bin('<<', id(st), lit(5))),
      A('=', id(st), bin('>>>', id(st), lit(0))),
      A('^=', index(id(bytes), id(i)), bin('&', id(st), lit(255))),
    ]),
  ];
  if (policy.mode === 'utf16') {
    rvBody.push(decl(o, lit(''), 'let'));
    rvBody.push(forRange(
      i,
      lit(0),
      bin('<', bin('+', id(i), lit(1)), prop(id(bytes), 'length')),
      assign(id(i), bin('+', id(i), lit(2))),
      [
        A('+=', id(o), call(prop(global('String'), 'fromCharCode'), [
          bin('|', index(id(bytes), id(i)), bin('<<', index(id(bytes), bin('+', id(i), lit(1))), lit(8))),
        ])),
      ],
    ));
    rvBody.push(ret(id(o)));
  } else {
    rvBody.push(decl(o, lit(''), 'let'));
    rvBody.push(decl(i, lit(0), 'let'));
    rvBody.push(whileStmt(bin('<', id(i), prop(id(bytes), 'length')), [
      decl(f, index(id(bytes), id(i))),
      A('+=', id(i), lit(1)),
      ifStmt(bin('<', id(f), lit(128)), [
        A('+=', id(o), call(prop(global('String'), 'fromCharCode'), [id(f)])),
      ], [
        ifStmt(bin('===', bin('&', id(f), lit(224)), lit(192)), [
          decl(t1, index(id(bytes), id(i))),
          A('+=', id(i), lit(1)),
          A('+=', id(o), call(prop(global('String'), 'fromCharCode'), [
            bin('|', bin('<<', bin('&', id(f), lit(31)), lit(6)), bin('&', id(t1), lit(63))),
          ])),
        ], [
          decl(t1, index(id(bytes), id(i))),
          A('+=', id(i), lit(1)),
          decl(t2, index(id(bytes), id(i))),
          A('+=', id(i), lit(1)),
          A('+=', id(o), call(prop(global('String'), 'fromCharCode'), [
            bin(
              '|',
              bin('|', bin('<<', bin('&', id(f), lit(15)), lit(12)), bin('<<', bin('&', id(t1), lit(63)), lit(6))),
              bin('&', id(t2), lit(63)),
            ),
          ])),
        ]),
      ]),
    ]));
    rvBody.push(ret(id(o)));
  }

  const ckF = fresh('f');
  const ckI = fresh('i');
  const ckV = fresh('v');
  const ckL = fresh('l');
  const ckX = fresh('x');
  const ckS = fresh('s');
  const ckBody: JsStmt[] = [
    decl(ckV, index(prop(id(ckF), 'k'), id(ckI))),
    ifStmt(
      bin(
        '||',
        bin('===', id(ckV), lit(null)),
        bin(
          '||',
          bin('!==', un('typeof', id(ckV)), lit('object')),
          bin('!==', prop(id(ckV), 'z'), lit(1)),
        ),
      ),
      [ret(id(ckV))],
    ),
    decl(ckL, prop(id(ckF), 'pl'), 'let'),
    ifStmt(
      bin(
        '||',
        bin('===', id(ckL), un('void', lit(0))),
        bin('!==', prop(id(ckF), 'pn'), prop(id(ckF), 'nd')),
      ),
      [
        ifStmt(bin('!==', id(ckL), un('void', lit(0))), [
          expr(call(prop(id(ckL), 'fill'), [lit(0)])),
          decl(ckX, call(prop(literalList(), 'indexOf'), [id(ckL)])),
          ifStmt(bin('>=', id(ckX), lit(0)), [
            expr(call(prop(literalList(), 'splice'), [id(ckX), lit(1)])),
          ]),
        ]),
        expr(assign(
          id(ckL),
          assign(
            prop(id(ckF), 'pl'),
            call(
              prop(newExpr(global('Array'), [prop(prop(id(ckF), 'k'), 'length')]), 'fill'),
              [un('void', lit(0))],
            ),
          ),
        )),
        expr(assign(prop(id(ckF), 'pn'), prop(id(ckF), 'nd'))),
        expr(call(prop(literalList(), 'push'), [id(ckL)])),
        expr(assign(prop(id(PS), 'activeLuts'), prop(literalList(), 'length'))),
      ],
    ),
    decl(ckS, index(id(ckL), id(ckI)), 'let'),
    ifStmt(bin('===', id(ckS), un('void', lit(0))), [
      expr(assign(id(ckS), call(id(rv), [id(ckV)]))),
      expr(assign(index(id(ckL), id(ckI)), id(ckS))),
      A('=', prop(id(PS), 'decodes'), bin('+', prop(id(PS), 'decodes'), lit(1))),
      A(
        '=',
        prop(id(PS), 'bytes'),
        bin(
          '+',
          prop(id(PS), 'bytes'),
          bin('+', prop(prop(id(ckV), 'b'), 'length'), bin('*', prop(id(ckS), 'length'), lit(2))),
        ),
      ),
    ]),
    ret(id(ckS)),
  ];

  const xlF = fresh('f');
  const xlX = fresh('x');
  const xlI = fresh('i');
  const xlBody: JsStmt[] = [
    ifStmt(bin('!==', prop(id(xlF), 'pl'), un('void', lit(0))), [
      expr(call(prop(prop(id(xlF), 'pl'), 'fill'), [lit(0)])),
      decl(xlX, call(prop(literalList(), 'indexOf'), [prop(id(xlF), 'pl')])),
      ifStmt(bin('>=', id(xlX), lit(0)), [
        expr(call(prop(literalList(), 'splice'), [id(xlX), lit(1)])),
      ]),
      expr(assign(prop(id(xlF), 'pl'), un('void', lit(0)))),
      expr(assign(prop(id(PS), 'activeLuts'), prop(literalList(), 'length'))),
    ]),
    ifStmt(bin('===', prop(id(xlF), 'ep'), un('void', lit(0))), [ret()]),
    expr(assign(prop(id(xlF), 'ep'), un('void', lit(0)))),
    A('=', prop(id(EP), 'n'), bin('-', prop(id(EP), 'n'), lit(1))),
    expr(assign(prop(id(PS), 'refCount'), prop(id(EP), 'n'))),
    ifStmt(bin('===', prop(id(EP), 'n'), lit(0)), [
      forRange(xlI, lit(0), bin('<', id(xlI), prop(literalList(), 'length')), increment(xlI), [
        expr(call(prop(index(literalList(), id(xlI)), 'fill'), [lit(0)])),
      ]),
      expr(assign(prop(literalList(), 'length'), lit(0))),
      expr(assign(prop(id(PS), 'activeLuts'), lit(0))),
      A('=', prop(id(PS), 'wipes'), bin('+', prop(id(PS), 'wipes'), lit(1))),
    ]),
  ];

  return {
    symbols: {
      _EK: EK,
      _PS: PS,
      _EP: EP,
      _km: km,
      _rv: rv,
      _ck: ck,
      _xl: xl,
    },
    stmts: [
      decl(EK, lit(policy.epochKey >>> 0)),
      decl(PS, object([
        { key: 'calls', value: lit(0) },
        { key: 'decodes', value: lit(0) },
        { key: 'bytes', value: lit(0) },
        { key: 'refCount', value: lit(0) },
        { key: 'activeLuts', value: lit(0) },
        { key: 'wipes', value: lit(0) },
      ])),
      decl(EP, object([
        { key: 'i', value: lit(0) },
        { key: 'n', value: lit(0) },
        { key: 'q', value: lit(0) },
        { key: 'l', value: array([]) },
      ])),
      decl(mx, fn([h, v], mxBody)),
      decl(km, fn([a, b, c, d], kmBody)),
      decl(rv, fn([rvV], rvBody)),
      decl(ck, fn([ckF, ckI], ckBody)),
      decl(xl, fn([xlF], xlBody)),
    ],
  };
}

export interface NodePoolHelperOptions {
  readonly maxResidentNodes: number;
  /** Program table symbol; pool entries live off `P[id].n`. */
  readonly P: SymId;
}

/**
 * Standalone `NodePool` (`V2-7c-2b-4`): lazy spawn, code-only unseal, pin
 * counts and `pins === 0` LRU wipe. `Map` methods are captured once and called
 * through `.call`, so patching `Map.prototype` after load does not break it.
 */
export function buildNodePoolHelper(
  fresh: (hint?: string) => SymId,
  options: NodePoolHelperOptions,
): RuntimeHelperBuild {
  const PM = fresh('PM');
  const mg = fresh('mg');
  const ms = fresh('ms');
  const md = fresh('md');
  const mfe = fresh('mfe');
  const NM = fresh('NM');
  const mx = fresh('mx');
  const nu = fresh('nu');
  const np = fresh('np');
  const nv = fresh('nv');
  const na = fresh('na');
  const nr = fresh('nr');
  const ne = fresh('ne');
  const h = fresh('h');
  const v = fresh('v');
  const A = (
    op: '=' | '+=' | '-=' | '^=',
    target: JsExpr,
    value: JsExpr,
  ): JsStmt => ({ kind: 'expr', expr: { kind: 'assign', op, target, value } });
  const table = (idsym: SymId): JsExpr => index(id(options.P), id(idsym));

  const nuId = fresh('id');
  const nuK = fresh('k');
  const ns = fresh('ns');
  const nd = fresh('nd');
  const pd = fresh('pd');
  const x = fresh('x');
  const e = fresh('e');
  const j = fresh('j');
  const ed = fresh('ed');
  const hp = fresh('hp');
  const b = fresh('b');
  const st = fresh('st');
  const o = fresh('o');
  const i = fresh('i');
  const nuBody: JsStmt[] = [
    decl(ns, prop(table(nuId), 'n')),
    decl(nd, index(id(ns), id(nuK))),
    ifStmt(un('!', prop(id(nd), 'l')), [ret(call(prop(prop(id(nd), 'c'), 'slice'), []))]),
    decl(pd, lit(FNV_OFFSET_BASIS), 'let'),
    ifStmt(
      bin('===', id(nuK), lit(0)),
      [
        decl(x, prop(table(nuId), 'x')),
        ifStmt(bin('!==', id(x), un('void', lit(0))), [
          A('=', id(pd), call(id(mx), [id(pd), prop(id(x), 'length')])),
          forRange(e, lit(0), bin('<', id(e), prop(id(x), 'length')), increment(e), [
            decl(ed, index(id(x), id(e))),
            A('=', id(pd), call(id(mx), [id(pd), prop(id(ed), 'length')])),
            forRange(j, lit(0), bin('<', id(j), prop(id(ed), 'length')), increment(j), [
              decl(hp, index(id(ed), id(j))),
              A('=', id(pd), call(id(mx), [id(pd), index(id(hp), lit(0))])),
              A('=', id(pd), call(id(mx), [id(pd), index(id(hp), lit(1))])),
              A('=', id(pd), call(id(mx), [id(pd), prop(index(id(hp), lit(2)), 'length')])),
              forRange(
                b,
                lit(0),
                bin('<', id(b), prop(index(id(hp), lit(2)), 'length')),
                increment(b),
                [
                  A(
                    '=',
                    id(pd),
                    call(id(mx), [id(pd), index(index(id(hp), lit(2)), id(b))]),
                  ),
                ],
              ),
            ]),
          ]),
        ]),
      ],
      [A('=', id(pd), prop(index(id(ns), bin('-', id(nuK), lit(1))), 'd'))],
    ),
    decl(
      st,
      bin('||', call(id(mx), [call(id(mx), [id(pd), id(nuId)]), id(nuK)]), lit(1831565813)),
      'let',
    ),
    decl(o, newExpr(global('Uint16Array'), [prop(prop(id(nd), 'c'), 'length')])),
    forRange(i, lit(0), bin('<', id(i), prop(prop(id(nd), 'c'), 'length')), increment(i), [
      A('^=', id(st), bin('<<', id(st), lit(13))),
      A('^=', id(st), bin('>>>', id(st), lit(17))),
      A('^=', id(st), bin('<<', id(st), lit(5))),
      A('=', id(st), bin('>>>', id(st), lit(0))),
      A(
        '=',
        index(id(o), id(i)),
        bin('^', index(prop(id(nd), 'c'), id(i)), bin('&', id(st), lit(65535))),
      ),
    ]),
    ret(id(o)),
  ];

  const nvVk = fresh('vk');
  const nvE = fresh('e');
  const nvK2 = fresh('k');
  const nvV = fresh('v');
  const nvBody: JsStmt[] = [
    whileStmt(bin('>', prop(id(np), 'size'), id(NM)), [
      decl(nvVk, un('void', lit(0)), 'let'),
      expr(call(prop(id(mfe), 'call'), [
        id(np),
        fn([nvE, nvK2], [
          ifStmt(
            bin(
              '&&',
              bin('===', id(nvVk), un('void', lit(0))),
              bin('===', index(id(nvE), lit(1)), lit(0)),
            ),
            [A('=', id(nvVk), id(nvK2))],
          ),
        ]),
      ])),
      ifStmt(bin('===', id(nvVk), un('void', lit(0))), [ret()]),
      decl(nvV, call(prop(id(mg), 'call'), [id(np), id(nvVk)])),
      expr(call(prop(index(id(nvV), lit(0)), 'fill'), [lit(0)])),
      expr(call(prop(id(md), 'call'), [id(np), id(nvVk)])),
    ]),
  ];

  const naId = fresh('id');
  const naK = fresh('k');
  const naKey = fresh('key');
  const naE = fresh('e');
  const naCode = fresh('code');
  const naBody: JsStmt[] = [
    decl(naKey, bin('+', bin('*', id(naId), lit(65536)), id(naK))),
    decl(naE, call(prop(id(mg), 'call'), [id(np), id(naKey)])),
    ifStmt(bin('!==', id(naE), un('void', lit(0))), [
      A('=', index(id(naE), lit(1)), bin('+', index(id(naE), lit(1)), lit(1))),
      expr(call(prop(id(md), 'call'), [id(np), id(naKey)])),
      expr(call(prop(id(ms), 'call'), [id(np), id(naKey), id(naE)])),
      expr(call(id(nv), [])),
      ret(index(id(naE), lit(0))),
    ]),
    decl(naCode, call(id(nu), [id(naId), id(naK)])),
    expr(call(prop(id(ms), 'call'), [id(np), id(naKey), array([id(naCode), lit(1)])])),
    expr(call(id(nv), [])),
    ret(id(naCode)),
  ];

  const nrId = fresh('id');
  const nrK = fresh('k');
  const nrKey = fresh('key');
  const nrE = fresh('e');
  const nrBody: JsStmt[] = [
    decl(nrKey, bin('+', bin('*', id(nrId), lit(65536)), id(nrK))),
    decl(nrE, call(prop(id(mg), 'call'), [id(np), id(nrKey)])),
    ifStmt(bin('===', id(nrE), un('void', lit(0))), [ret()]),
    ifStmt(bin('>', index(id(nrE), lit(1)), lit(0)), [
      A('=', index(id(nrE), lit(1)), bin('-', index(id(nrE), lit(1)), lit(1))),
    ]),
    expr(call(id(nv), [])),
  ];

  const neId = fresh('id');
  const neK = fresh('k');
  const neKey = fresh('key');
  const neE = fresh('e');
  const neCode = fresh('code');
  const neBody: JsStmt[] = [
    decl(neKey, bin('+', bin('*', id(neId), lit(65536)), id(neK))),
    decl(neE, call(prop(id(mg), 'call'), [id(np), id(neKey)])),
    ifStmt(bin('!==', id(neE), un('void', lit(0))), [
      expr(call(prop(id(md), 'call'), [id(np), id(neKey)])),
      expr(call(prop(id(ms), 'call'), [id(np), id(neKey), id(neE)])),
      ret(index(id(neE), lit(0))),
    ]),
    decl(neCode, call(id(nu), [id(neId), id(neK)])),
    expr(call(prop(id(ms), 'call'), [id(np), id(neKey), array([id(neCode), lit(1)])])),
    ret(id(neCode)),
  ];

  return {
    symbols: { _na: na, _nr: nr, _ne: ne },
    stmts: [
      decl(PM, global('Map')),
      decl(mg, prop(prop(global('Map'), 'prototype'), 'get')),
      decl(ms, prop(prop(global('Map'), 'prototype'), 'set')),
      decl(md, prop(prop(global('Map'), 'prototype'), 'delete')),
      decl(mfe, prop(prop(global('Map'), 'prototype'), 'forEach')),
      decl(NM, lit(options.maxResidentNodes)),
      decl(mx, fn([h, v], [
        ret(bin('>>>', call(prop(global('Math'), 'imul'), [
          bin('>>>', bin('^', id(h), bin('>>>', id(v), lit(0))), lit(0)),
          lit(FNV_PRIME),
        ]), lit(0))),
      ])),
      decl(nu, fn([nuId, nuK], nuBody)),
      decl(np, newExpr(id(PM), [])),
      decl(nv, fn([], nvBody, true)),
      decl(na, fn([naId, naK], naBody)),
      decl(nr, fn([nrId, nrK], nrBody)),
      decl(ne, fn([neId, neK], neBody)),
    ],
  };
}

export interface IntegrityHelperOptions {
  readonly hasChaos: boolean;
  readonly tamper: 'passive' | 'degrade' | 'trap';
  /** Program table symbol. */
  readonly P: SymId;
}

/**
 * `INV-C1` verifier (`V2-7c-2b-5`). Folds the chaos edge table (when present)
 * and every node's engine, code and permutation into one FNV-1a digest.
 */
export function buildIntegrityHelper(
  fresh: (hint?: string) => SymId,
  options: IntegrityHelperOptions,
): RuntimeHelperBuild {
  const V = fresh('V');
  const vf = fresh('vf');
  const mx = fresh('mx');
  const mh = fresh('h');
  const mv = fresh('v');
  const idF = fresh('id');
  const n = fresh('n');
  const h = fresh('h');
  const k = fresh('k');
  const nd = fresh('nd');
  const y = fresh('y');
  const i = fresh('i');
  const x = fresh('x');
  const e = fresh('e');
  const j = fresh('j');
  const ed = fresh('ed');
  const hp = fresh('hp');
  const b = fresh('b');
  const A = (
    op: '=',
    target: JsExpr,
    value: JsExpr,
  ): JsStmt => ({ kind: 'expr', expr: { kind: 'assign', op, target, value } });
  const nodeTable = (): JsExpr => prop(index(id(options.P), id(idF)), 'n');
  const nodeAt = (): JsExpr => prop(index(id(options.P), id(idF)), 'x');

  const body: JsStmt[] = [
    decl(n, nodeTable()),
    decl(h, lit(FNV_OFFSET_BASIS), 'let'),
  ];
  if (options.hasChaos) {
    body.push(
      decl(x, nodeAt()),
      ifStmt(bin('!==', id(x), un('void', lit(0))), [
        A('=', id(h), call(id(mx), [id(h), prop(id(x), 'length')])),
        forRange(e, lit(0), bin('<', id(e), prop(id(x), 'length')), increment(e), [
          decl(ed, index(id(x), id(e))),
          A('=', id(h), call(id(mx), [id(h), prop(id(ed), 'length')])),
          forRange(j, lit(0), bin('<', id(j), prop(id(ed), 'length')), increment(j), [
            decl(hp, index(id(ed), id(j))),
            A('=', id(h), call(id(mx), [id(h), index(id(hp), lit(0))])),
            A('=', id(h), call(id(mx), [id(h), index(id(hp), lit(1))])),
            A('=', id(h), call(id(mx), [id(h), prop(index(id(hp), lit(2)), 'length')])),
            forRange(
              b,
              lit(0),
              bin('<', id(b), prop(index(id(hp), lit(2)), 'length')),
              increment(b),
              [A('=', id(h), call(id(mx), [id(h), index(index(id(hp), lit(2)), id(b))]))],
            ),
          ]),
        ]),
      ]),
    );
  }
  body.push(
    forRange(k, lit(0), bin('<', id(k), prop(id(n), 'length')), increment(k), [
      decl(nd, index(id(n), id(k))),
      A('=', id(h), call(id(mx), [id(h), bin('|', prop(id(nd), 'e'), lit(0))])),
      A('=', id(h), call(id(mx), [id(h), prop(prop(id(nd), 'c'), 'length')])),
      forRange(i, lit(0), bin('<', id(i), prop(prop(id(nd), 'c'), 'length')), increment(i), [
        A('=', id(h), call(id(mx), [id(h), index(prop(id(nd), 'c'), id(i))])),
      ]),
      decl(y, prop(id(nd), 'y')),
      A(
        '=',
        id(h),
        call(id(mx), [
          id(h),
          cond(
            bin('===', id(y), un('void', lit(0))),
            lit(0),
            prop(id(y), 'length'),
          ),
        ]),
      ),
      ifStmt(bin('!==', id(y), un('void', lit(0))), [
        forRange(i, lit(0), bin('<', id(i), prop(id(y), 'length')), increment(i), [
          A('=', id(h), call(id(mx), [id(h), index(id(y), id(i))])),
        ]),
      ]),
      ...(options.tamper === 'degrade'
        ? []
        : [
            ifStmt(
              bin(
                '&&',
                bin('!==', prop(id(nd), 'd'), un('void', lit(0))),
                bin('!==', prop(id(nd), 'd'), id(h)),
              ),
              [
                ...(options.tamper === 'trap' ? [{ kind: 'debugger' as const }] : []),
                throwStmt(
                  newExpr(global('RangeError'), [
                    lit('vmify: mesh node integrity check failed'),
                  ]),
                ),
              ],
            ),
          ]),
    ]),
    A('=', index(id(V), id(idF)), lit(1)),
  );

  return {
    symbols: { _V: V, _vf: vf },
    stmts: [
      decl(V, newExpr(global('Uint8Array'), [prop(id(options.P), 'length')])),
      decl(mx, fn([mh, mv], [
        ret(bin('>>>', call(prop(global('Math'), 'imul'), [
          bin('>>>', bin('^', id(mh), bin('>>>', id(mv), lit(0))), lit(0)),
          lit(FNV_PRIME),
        ]), lit(0))),
      ])),
      decl(vf, fn([idF], body)),
    ],
  };
}
