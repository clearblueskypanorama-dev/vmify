import type { JsExpr, JsStmt, SymId } from '../js-ast/nodes.js';
import type { RuntimeBuildContext, RuntimeHelperGroupDef } from '../js-ast/context.js';
import { js } from '../js-ast/builders.js';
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

const {
  global,
  id,
  lit,
  bin,
  un,
  cond,
  call,
  prop,
  index,
  array,
  object,
  assign,
  ret,
  throwStmt,
  ifStmt,
  whileStmt,
  forRange,
  newExpr,
} = js;
const fn = (
  params: readonly SymId[],
  body: readonly JsStmt[],
  isArrow = false,
): JsExpr => js.fn(params, body, isArrow ? { isArrow: true } : undefined);
const expr = js.exprStmt;
const decl = (
  sym: SymId,
  init: JsExpr | undefined,
  declKind: 'const' | 'let' = 'const',
): JsStmt => (declKind === 'let' ? js.letDecl(sym, init) : js.constDecl(sym, init));
const assignStmt = js.assignStmt;
const callStmt = (callee: JsExpr, args: readonly JsExpr[]): JsStmt =>
  js.exprStmt(js.call(callee, args));
const increment = js.inc;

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

export function buildTdzHelper(
  fresh: (hint?: string) => SymId,
  zeroIntrinsicCore = false,
): RuntimeHelperBuild {
  const T = fresh('T');
  return {
    symbols: { _T: T },
    stmts: [
      decl(T, zeroIntrinsicCore ? object([]) : call(global('Symbol'), [])),
    ],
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
  /** Pair-array `env` bridge without `Object.defineProperties` (`V2-8a`). */
  readonly zeroIntrinsicCore?: boolean;
  /** Capture `hasOwnProperty` through `uncurryThis` (`V2-8a`). */
  readonly captureIntrinsics?: boolean;
}

export function buildGlobalHelpers(
  fresh: (hint?: string) => SymId,
  deps: GlobalHelperDeps = {},
  captureMethod?: (path: readonly [string, 'prototype', string]) => SymId,
): RuntimeHelperBuild {
  const has = fresh('has');
  const lg = fresh('lg');
  const sg = fresh('sg');
  const tg = fresh('tg');
  const ctx = fresh('ctx');
  const n = fresh('n');
  const v = fresh('v');
  const st = fresh('st');
  const zero = deps.zeroIntrinsicCore === true;
  const env = (): JsExpr => prop(id(ctx), 'env');
  const hasEnv = (): JsExpr =>
    bin(
      '&&',
      env(),
      zero && deps.captureIntrinsics === true && captureMethod !== undefined
        ? call(id(has), [env(), id(n)])
        : call(prop(id(has), 'call'), [env(), id(n)]),
    );
  const envEntry = (): JsExpr => index(env(), id(n));
  const envGetter = (): JsExpr => index(envEntry(), lit(0));
  const envSetter = (): JsExpr => index(envEntry(), lit(1));
  const envWrite =
    deps.envBridge === true
      ? throwStmt(newExpr(global('TypeError'), [lit('Assignment to constant variable.')]))
      : null;
  const readOnly =
    envWrite ??
    throwStmt(newExpr(global('TypeError'), [lit('Cannot assign to read only property')]));

  return {
    symbols: { _has: has, _lg: lg, _sg: sg, _tg: tg },
    stmts: [
      zero && deps.captureIntrinsics === true && captureMethod !== undefined
        ? decl(has, id(captureMethod(['Object', 'prototype', 'hasOwnProperty'])))
        : decl(has, prop(prop(global('Object'), 'prototype'), 'hasOwnProperty')),
      decl(lg, fn([ctx, n], [
        ifStmt(hasEnv(), [ret(zero ? call(envGetter(), []) : envEntry())]),
        ifStmt(un('!', bin('in', id(n), global('globalThis'))), [
          throwStmt(newExpr(global('ReferenceError'), [bin('+', id(n), lit(' is not defined'))])),
        ]),
        ret(index(global('globalThis'), id(n))),
      ])),
      decl(sg, fn([ctx, n, v, st], [
        ifStmt(hasEnv(), zero
          ? [
              ifStmt(bin('===', envSetter(), un('void', lit(0))), [
                ifStmt(envWrite === null ? bin('&&', id(st), lit(true)) : lit(true), [readOnly]),
                ret(),
              ]),
              expr(call(envSetter(), [id(v)])),
              ret(),
            ]
          : [
              ifStmt(
                envWrite === null
                  ? bin(
                      '&&',
                      un('!', call(prop(global('Reflect'), 'set'), [env(), id(n), id(v)])),
                      id(st),
                    )
                  : un('!', call(prop(global('Reflect'), 'set'), [env(), id(n), id(v)])),
                [readOnly],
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
        ifStmt(hasEnv(), [
          ret(zero ? un('typeof', call(envGetter(), [])) : un('typeof', envEntry())),
        ]),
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

/**
 * 32-bit multiply without `Math.imul` (`V2-8a`). Splitting at 16 bits keeps
 * every intermediate product below `2^53`, so the low 32 bits are exact.
 */
export const HELPER_IMUL32: RuntimeHelperGroupDef<{ readonly fn: SymId }> = {
  id: 'imul32',
  build(ctx) {
    const a = ctx.freshSym('a');
    const b = ctx.freshSym('b');
    const lo = ctx.freshSym('lo');
    const hi = ctx.freshSym('hi');
    const im = ctx.freshSym('im');
    return {
      exports: { fn: im },
      stmts: [
        decl(im, fn([a, b], [
          expr(assign(id(a), bin('|', id(a), lit(0)))),
          expr(assign(id(b), bin('|', id(b), lit(0)))),
          decl(lo, bin('*', bin('&', id(a), lit(65535)), id(b))),
          decl(
            hi,
            bin(
              '<<',
              bin('*', bin('>>>', id(a), lit(16)), bin('&', id(b), lit(65535))),
              lit(16),
            ),
          ),
          ret(bin('|', bin('+', id(lo), id(hi)), lit(0))),
        ])),
      ],
    };
  },
};

/**
 * Shared FNV-1a fold (`V2-7.3`). Integrity, node-pool and per-call helpers all
 * request this group, so the bundle carries exactly one `_mx` declaration.
 */
export const HELPER_FNV1A_MIX: RuntimeHelperGroupDef<{ readonly fn: SymId }> = {
  id: 'fnv1a-mix',
  build(ctx) {
    const h = ctx.freshSym('h');
    const v = ctx.freshSym('v');
    const mx = ctx.freshSym('mx');
    const multiply = (left: JsExpr, right: JsExpr): JsExpr =>
      ctx.zeroIntrinsicCore
        ? call(id(ctx.useHelper(HELPER_IMUL32)), [left, right])
        : call(prop(global('Math'), 'imul'), [left, right]);
    return {
      exports: { fn: mx },
      stmts: [
        decl(mx, fn([h, v], [
          ret(bin('>>>', multiply(
            bin('>>>', bin('^', id(h), bin('>>>', id(v), lit(0))), lit(0)),
            lit(FNV_PRIME),
          ), lit(0))),
        ])),
      ],
    };
  },
};

/** One FNV-1a fold over a 32-bit word, as a JS expression. */
export function fnv1aMixExpr(h: string, value: string): string {
  return `Math.imul((${h} ^ (${value} >>> 0)) >>> 0, ${String(FNV_PRIME)}) >>> 0`;
}

/**
 * Base64 text to byte array (`V2-7.3`). Literal blinding, per-call decoding and
 * the packed decoder all share this declaration.
 */
export const HELPER_B64_DECODE: RuntimeHelperGroupDef<{ readonly fn: SymId }> = {
  id: 'b64-decode',
  stage: 'pre-table',
  build(ctx) {
    const s = ctx.freshSym('s');
    const b = ctx.freshSym('b');
    const v = ctx.freshSym('v');
    const nb = ctx.freshSym('nb');
    const i = ctx.freshSym('i');
    const c = ctx.freshSym('c');
    const d = ctx.freshSym('d');
    const decode = ctx.freshSym('b64');
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const zero = ctx.zeroIntrinsicCore;
    const map = zero ? ctx.freshSym('b64m') : undefined;
    const alphabet = object(
      [...letters].map((letter, value) => ({ key: letter, value: lit(value) })),
    );
    const digit = zero
      ? cond(
          bin('===', index(id(s), id(i)), lit('=')),
          lit(61),
          cond(
            bin('===', index(id(map!), index(id(s), id(i))), un('void', lit(0))),
            lit(63),
            index(id(map!), index(id(s), id(i))),
          ),
        )
      : cond(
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
    return {
      exports: { fn: decode },
      stmts: [
        ...(zero ? [decl(map!, alphabet)] : []),
        decl(decode, fn([s], [
          decl(b, array([])),
          decl(v, lit(0), 'let'),
          decl(nb, lit(0), 'let'),
          forRange(i, lit(0), bin('<', id(i), prop(id(s), 'length')), increment(i), [
            ...(zero ? [] : [decl(c, call(prop(id(s), 'charCodeAt'), [id(i)]))]),
            ifStmt(
              bin(
                '===',
                zero ? index(id(s), id(i)) : id(c),
                zero ? lit('=') : lit(61),
              ),
              [{ kind: 'break' }],
            ),
            decl(d, digit),
            assignStmt(id(v), bin('&', bin('|', bin('<<', id(v), lit(6)), id(d)), lit(0xffffff))),
            assignStmt(id(nb), lit(6), '+='),
            ifStmt(bin('>=', id(nb), lit(8)), [
              assignStmt(id(nb), lit(8), '-='),
              zero
                ? assignStmt(
                    index(id(b), prop(id(b), 'length')),
                    bin('&', bin('>>', id(v), id(nb)), lit(255)),
                  )
                : expr(call(prop(id(b), 'push'), [
                    bin('&', bin('>>', id(v), id(nb)), lit(255)),
                  ])),
            ]),
          ]),
          ret(id(b)),
        ])),
      ],
    };
  },
};

/**
 * In-place xorshift32 byte mask (`V2-7.3`). Sealing and unsealing are the same
 * XOR, so the literals, per-call records and wire payloads share one loop.
 */
export const HELPER_XOR_STREAM: RuntimeHelperGroupDef<{ readonly fn: SymId }> = {
  id: 'xor-stream',
  stage: 'pre-table',
  build(ctx) {
    const b = ctx.freshSym('b');
    const key = ctx.freshSym('key');
    const fallback = ctx.freshSym('fb');
    const st = ctx.freshSym('st');
    const i = ctx.freshSym('i');
    const xor = ctx.freshSym('xs');
    return {
      exports: { fn: xor },
      stmts: [
        decl(xor, fn([b, key, fallback], [
          decl(st, bin('||', bin('>>>', id(key), lit(0)), id(fallback)), 'let'),
          forRange(i, lit(0), bin('<', id(i), prop(id(b), 'length')), increment(i), [
            assignStmt(id(st), bin('<<', id(st), lit(13)), '^='),
            assignStmt(id(st), bin('>>>', id(st), lit(17)), '^='),
            assignStmt(id(st), bin('<<', id(st), lit(5)), '^='),
            assignStmt(id(st), bin('>>>', id(st), lit(0))),
            assignStmt(index(id(b), id(i)), bin('&', id(st), lit(255)), '^='),
          ]),
        ])),
      ],
    };
  },
};

/** UTF-16LE byte pair decode (`V2-7.3`). */
export const HELPER_UTF16_DECODE: RuntimeHelperGroupDef<{ readonly fn: SymId }> = {
  id: 'utf16-decode',
  stage: 'pre-table',
  build(ctx) {
    const b = ctx.freshSym('b');
    const o = ctx.freshSym('o');
    const i = ctx.freshSym('i');
    const decode = ctx.freshSym('u16');
    return {
      exports: { fn: decode },
      stmts: [
        decl(decode, fn([b], [
          decl(o, lit(''), 'let'),
          forRange(
            i,
            lit(0),
            bin('<', bin('+', id(i), lit(1)), prop(id(b), 'length')),
            assign(id(i), bin('+', id(i), lit(2))),
            [
              assignStmt(
                id(o),
                call(prop(global('String'), 'fromCharCode'), [
                  bin('|', index(id(b), id(i)), bin('<<', index(id(b), bin('+', id(i), lit(1))), lit(8))),
                ]),
                '+=',
              ),
            ],
          ),
          ret(id(o)),
        ])),
      ],
    };
  },
};

/** WTF-8 byte decode (`V2-7.3`). */
export const HELPER_WTF8_DECODE: RuntimeHelperGroupDef<{ readonly fn: SymId }> = {
  id: 'wtf8-decode',
  stage: 'pre-table',
  build(ctx) {
    const b = ctx.freshSym('b');
    const o = ctx.freshSym('o');
    const i = ctx.freshSym('i');
    const f = ctx.freshSym('f');
    const t1 = ctx.freshSym('t1');
    const t2 = ctx.freshSym('t2');
    const decode = ctx.freshSym('w8');
    return {
      exports: { fn: decode },
      stmts: [
        decl(decode, fn([b], [
          decl(o, lit(''), 'let'),
          decl(i, lit(0), 'let'),
          whileStmt(bin('<', id(i), prop(id(b), 'length')), [
            decl(f, index(id(b), id(i))),
            assignStmt(id(i), lit(1), '+='),
            ifStmt(bin('<', id(f), lit(128)), [
              assignStmt(id(o), call(prop(global('String'), 'fromCharCode'), [id(f)]), '+='),
            ], [
              ifStmt(bin('===', bin('&', id(f), lit(224)), lit(192)), [
                decl(t1, index(id(b), id(i))),
                assignStmt(id(i), lit(1), '+='),
                assignStmt(id(o), call(prop(global('String'), 'fromCharCode'), [
                  bin('|', bin('<<', bin('&', id(f), lit(31)), lit(6)), bin('&', id(t1), lit(63))),
                ]), '+='),
              ], [
                decl(t1, index(id(b), id(i))),
                assignStmt(id(i), lit(1), '+='),
                decl(t2, index(id(b), id(i))),
                assignStmt(id(i), lit(1), '+='),
                assignStmt(id(o), call(prop(global('String'), 'fromCharCode'), [
                  bin(
                    '|',
                    bin('|', bin('<<', bin('&', id(f), lit(15)), lit(12)), bin('<<', bin('&', id(t1), lit(63)), lit(6))),
                    bin('&', id(t2), lit(63)),
                  ),
                ]), '+='),
              ]),
            ]),
          ]),
          ret(id(o)),
        ])),
      ],
    };
  },
};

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
 * Reversible decoy lease helpers (`V2-8e`).
 *
 * `_i32(v)` accepts only exact Int32 values, refusing `-0`, `NaN`, floats and
 * non-numbers. `_fl(f)` restores an active Tier 1 swap or Tier 2 XOR mask in
 * O(1), so every exception, await and node boundary can call it unconditionally.
 */
export const HELPER_LEASE: RuntimeHelperGroupDef<{
  readonly fl: SymId;
  readonly i32: SymId;
  readonly le: SymId;
}> = {
    id: 'lease',
    build(ctx) {
      const f = ctx.freshSym('f');
      const v = ctx.freshSym('v');
      const fl = ctx.freshSym('fl');
      const i32 = ctx.freshSym('i32');
      const le = ctx.freshSym('le');
      const n = ctx.freshSym('n');
      const q = ctx.freshSym('q');
      const p = ctx.freshSym('p');
      const m = ctx.freshSym('m');
      const r = ctx.freshSym('r');
      const t = ctx.freshSym('t');
      const tier = ctx.freshSym('tier');
      const lim = ctx.freshSym('lim');
      const i2 = ctx.freshSym('i2');
      const v2 = ctx.freshSym('v2');
      const m2 = ctx.freshSym('m2');
      const slots = prop(id(f), 'sl');
      const ms = prop(id(f), 'ms');
      const mm = prop(id(f), 'mm');
      const mp = prop(id(f), 'mp');
      const mq = prop(id(f), 'mq');
      return {
        exports: { fl, i32, le },
        stmts: [
          decl(
            fl,
            fn([f], [
              ifStmt(bin('>=', ms, lit(0)), [
                expr(assign(
                  index(slots, ms),
                  bin('|', bin('^', index(slots, ms), mm), lit(0)),
                )),
                expr(assign(ms, lit(-1))),
                expr(assign(mm, lit(0))),
              ]),
              ifStmt(bin('>=', mp, lit(0)), [
                decl(t, index(slots, mp), 'let'),
                expr(assign(index(slots, mp), index(slots, mq))),
                expr(assign(index(slots, mq), id(t))),
                expr(assign(mp, lit(-1))),
                expr(assign(mq, lit(-1))),
              ]),
            ]),
          ),
          decl(
            i32,
            fn(
              [v],
              [
                ret(
                  bin(
                    '&&',
                    bin('===', un('typeof', id(v)), lit('number')),
                    bin(
                      '&&',
                      bin('===', bin('|', id(v), lit(0)), id(v)),
                      bin('||', bin('!==', id(v), lit(0)), bin('>', bin('/', lit(1), id(v)), lit(0))),
                    ),
                  ),
                ),
              ],
              true,
            ),
          ),
          decl(
            le,
            fn([f, n, tier], [
              decl(q, prop(id(n), 'q'), 'let'),
              ifStmt(bin('!==', id(q), un('void', lit(0))), [
                ifStmt(bin('===', prop(id(q), 'length'), lit(0)), [ret()]),
                expr(call(id(fl), [id(f)])),
                decl(p, index(id(q), lit(0))),
                decl(v, index(slots, id(p))),
                ifStmt(call(id(i32), [id(v)]), [
                  decl(
                    m,
                    bin(
                      '|',
                      bin(
                        '^',
                        bin('^', prop(id(f), 'dk'), prop(id(f), 'k')),
                        bin('*', bin('+', id(p), lit(1)), lit(0x9e3779b9)),
                      ),
                      lit(0),
                    ),
                    'let',
                  ),
                  ifStmt(bin('===', id(m), lit(0)), [
                    expr(assign(id(m), lit(0x5bd1e995))),
                  ]),
                  expr(assign(ms, id(p))),
                  expr(assign(mm, id(m))),
                  expr(assign(index(slots, id(p)), bin('|', bin('^', id(v), id(m)), lit(0)))),
                ], [
                  ifStmt(bin('>', prop(id(q), 'length'), lit(1)), [
                    decl(r, index(id(q), lit(1))),
                    decl(t, index(slots, id(p)), 'let'),
                    expr(assign(index(slots, id(p)), index(slots, id(r)))),
                    expr(assign(index(slots, id(r)), id(t))),
                    expr(assign(mp, id(p))),
                    expr(assign(mq, id(r))),
                  ]),
                ]),
                ret(),
              ]),
              ifStmt(un('!', id(tier)), [ret()]),
              decl(
                lim,
                cond(bin('<', prop(slots, 'length'), lit(16)), prop(slots, 'length'), lit(16)),
              ),
              forRange(i2, lit(0), bin('<', id(i2), id(lim)), increment(i2), [
                decl(v2, index(slots, id(i2))),
                ifStmt(call(id(i32), [id(v2)]), [
                  decl(
                    m2,
                    bin(
                      '|',
                      bin(
                        '^',
                        bin('^', prop(id(f), 'dk'), prop(id(f), 'k')),
                        bin('*', bin('+', id(i2), lit(1)), lit(0x9e3779b9)),
                      ),
                      lit(0),
                    ),
                    'let',
                  ),
                  ifStmt(bin('===', id(m2), lit(0)), [
                    expr(assign(id(m2), lit(0x5bd1e995))),
                  ]),
                  expr(assign(ms, id(i2))),
                  expr(assign(mm, id(m2))),
                  expr(assign(index(slots, id(i2)), bin('|', bin('^', id(v2), id(m2)), lit(0)))),
                  ret(),
                ]),
              ]),
            ]),
          ),
        ],
      };
    },
  };

/**
 * Cooperative fiber scheduler (`V2-7c-2`). This used to be a raw string
 * emitter; it is now a JsAst helper group so the dispatch arms can reference
 * the symbol through the helper graph and drop it when unused.
 */
export function buildFiberHelper(
  ctx: RuntimeBuildContext,
  policy: FiberPolicy,
): RuntimeHelperBuild {
  const fresh = (hint?: string): SymId => ctx.freshSym(hint);
  const imul = (left: JsExpr, right: JsExpr): JsExpr =>
    ctx.zeroIntrinsicCore
      ? call(id(ctx.useHelper(HELPER_IMUL32)), [left, right])
      : call(prop(global('Math'), 'imul'), [left, right]);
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
      assignOp('=', id(k), imul(id(k), lit(0x2c1b3c6d))),
      assignOp('^=', id(k), bin('>>>', id(k), lit(12))),
      assignOp('^=', index(slots(), slotIndex()), id(k)),
    ]),
    assignOp('=', prop(id(st), 'k'), id(k)),
    decl(r, prop(id(st), 'r'), 'let'),
    forRange(i, lit(0), bin('<', id(i), id(d)), increment(i), [
      assignOp(
        '=',
        id(r),
        bin('|', bin('+', imul(id(r), lit(1664525)), lit(1013904223)), lit(0)),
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
  ctx: RuntimeBuildContext,
  mode: StringBlindingMode,
  perCall = false,
  palette?: string,
  records = false,
): RuntimeHelperBuild {
  const fresh = (hint?: string): SymId => ctx.freshSym(hint);
  const usePalette = ctx.zeroIntrinsicCore && palette !== undefined;
  const bs = fresh('bs');
  const s = fresh('s');
  const ms = fresh('ms');
  const b = fresh('b');
  const decodeBase64 = ctx.useHelper(HELPER_B64_DECODE);
  const xorStream = ctx.useHelper(HELPER_XOR_STREAM);
  const decodeString = usePalette
    ? undefined
    : ctx.useHelper(mode === 'utf16' ? HELPER_UTF16_DECODE : HELPER_WTF8_DECODE);
  const text = fresh('o');
  const at = fresh('i');
  const A = usePalette ? fresh('A') : undefined;
  const body: JsStmt[] = [
    decl(b, call(id(decodeBase64), [id(s)])),
  ];

  if (perCall || records) {
    body.push(ret(object([
      { key: 'z', value: lit(1) },
      { key: 'm', value: bin('>>>', id(ms), lit(0)) },
      { key: 'b', value: newExpr(global('Uint8Array'), [id(b)]) },
    ])));
  } else {
    body.push(expr(call(id(xorStream), [id(b), id(ms), lit(0x6d2b79f5)])));
    if (usePalette) {
      body.push(
        decl(text, lit(''), 'let'),
        forRange(
          at,
          lit(0),
          bin('<', bin('+', id(at), lit(1)), prop(id(b), 'length')),
          assign(id(at), lit(2), '+='),
          [
            assignStmt(
              id(text),
              index(id(A!), bin('|', index(id(b), id(at)), bin('<<', index(id(b), bin('+', id(at), lit(1))), lit(8)))),
              '+=',
            ),
          ],
        ),
        ret(id(text)),
      );
    } else {
      body.push(ret(call(id(decodeString!), [id(b)])));
    }
  }

  return {
    symbols: { _bs: bs },
    stmts: [
      ...(usePalette ? [decl(A!, lit(palette!))] : []),
      decl(bs, fn([s, ms], body)),
    ],
  };
}

/**
 * Per-call LUT and epoch bookkeeping (`V2-7c-2b-3`). Mirrors
 * `runtime/percall.ts`: masked records in `f.k`, a frame-local LUT, and a
 * ref-counted epoch that wipes every registered LUT at zero.
 */
export function buildPerCallHelper(
  ctx: RuntimeBuildContext,
  policy: PerCallPolicy,
  palette?: string,
): RuntimeHelperBuild {
  const fresh = (hint?: string): SymId => ctx.freshSym(hint);
  const usePalette = ctx.zeroIntrinsicCore && palette !== undefined;
  const mx = ctx.useHelper(HELPER_FNV1A_MIX);
  const EK = fresh('EK');
  const PS = fresh('PS');
  const EP = fresh('EP');
  const km = fresh('km');
  const rv = fresh('rv');
  const ck = fresh('ck');
  const xl = fresh('xl');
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

  const kmBody: JsStmt[] = [
    ret(call(id(mx), [
      call(id(mx), [call(id(mx), [id(a), id(b)]), id(c)]),
      id(d),
    ])),
  ];

  const bytes = fresh('rb');
  const rvV = fresh('r');
  const xorStream = ctx.useHelper(HELPER_XOR_STREAM);
  const decodeString = usePalette
    ? undefined
    : ctx.useHelper(policy.mode === 'utf16' ? HELPER_UTF16_DECODE : HELPER_WTF8_DECODE);
  const PL = usePalette ? fresh('A') : undefined;
  const text = usePalette ? fresh('o') : undefined;
  const at = usePalette ? fresh('i') : undefined;
  const rvBody: JsStmt[] = [
    decl(bytes, newExpr(global('Uint8Array'), [prop(id(rvV), 'b')])),
    expr(call(id(xorStream), [id(bytes), prop(id(rvV), 'm'), lit(0x6d2b79f5)])),
    ...(usePalette
      ? [
          decl(text!, lit(''), 'let'),
          forRange(
            at!,
            lit(0),
            bin('<', bin('+', id(at!), lit(1)), prop(id(bytes), 'length')),
            assign(id(at!), lit(2), '+='),
            [
              assignStmt(
                id(text!),
                index(id(PL!), bin('|', index(id(bytes), id(at!)), bin('<<', index(id(bytes), bin('+', id(at!), lit(1))), lit(8)))),
                '+=',
              ),
            ],
          ),
          ret(id(text!)),
        ]
      : [ret(call(id(decodeString!), [id(bytes)]))]),
  ];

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
      ...(usePalette ? [decl(PL!, lit(palette!))] : []),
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
  /** Fold 2-lane hop keys into the unseal chain (`V2-8c`). */
  readonly rolling?: boolean;
  /** Use the `_kf` cache instead of `n[k-1].d` (`V2-8c` c-3 `degrade`). */
  readonly computeKeys?: boolean;
  readonly keyChain?: RuntimeHelperGroupDef;
}

/**
 * Standalone `NodePool` (`V2-7c-2b-4`): lazy spawn, code-only unseal, pin
 * counts and `pins === 0` LRU wipe. `Map` methods are captured once and called
 * through `.call`, so patching `Map.prototype` after load does not break it.
 */
export function buildNodePoolHelper(
  ctx: RuntimeBuildContext,
  options: NodePoolHelperOptions,
): RuntimeHelperBuild {
  if (ctx.zeroIntrinsicCore) return buildFlatNodePoolHelper(ctx, options);
  const fresh = (hint?: string): SymId => ctx.freshSym(hint);
  const mx = ctx.useHelper(HELPER_FNV1A_MIX);
  const PM = fresh('PM');
  const mg = fresh('mg');
  const ms = fresh('ms');
  const md = fresh('md');
  const mfe = fresh('mfe');
  const NM = fresh('NM');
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
              ...(options.rolling === true
                ? [
                    ifStmt(bin('>', prop(id(hp), 'length'), lit(3)), [
                      A('=', id(pd), call(id(mx), [id(pd), index(id(hp), lit(3))])),
                    ]),
                  ]
                : []),
              A('=', id(pd), call(id(mx), [
                id(pd),
                prop(index(id(hp), lit(2)), 'length'),
              ])),
              forRange(
                b,
                lit(0),
                bin(
                  '<',
                  id(b),
                  prop(index(id(hp), lit(2)), 'length'),
                ),
                increment(b),
                [
                  A(
                    '=',
                    id(pd),
                    call(id(mx), [
                      id(pd),
                      index(
                        index(id(hp), lit(2)),
                        id(b),
                      ),
                    ]),
                  ),
                ],
              ),
            ]),
          ]),
        ]),
      ],
      [
        A(
          '=',
          id(pd),
          options.computeKeys === true && options.keyChain !== undefined
            ? index(
                call(id(ctx.useHelperGroup(options.keyChain)._kf!), [id(nuId)]),
                id(nuK),
              )
            : prop(index(id(ns), bin('-', id(nuK), lit(1))), 'd'),
        ),
      ],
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
      decl(nu, fn([nuId, nuK], nuBody)),
      decl(np, newExpr(id(PM), [])),
      decl(nv, fn([], nvBody, true)),
      decl(na, fn([naId, naK], naBody)),
      decl(nr, fn([nrId, nrK], nrBody)),
      decl(ne, fn([neId, neK], neBody)),
    ],
  };
}

/**
 * `zeroIntrinsicCore` node pool (`V2-8a`). A 4-slot LRU is a flat parallel
 * array instead of `Map`, so patching `Map.prototype` cannot disable sealing.
 */
function buildFlatNodePoolHelper(
  ctx: RuntimeBuildContext,
  options: NodePoolHelperOptions,
): RuntimeHelperBuild {
  const fresh = (hint?: string): SymId => ctx.freshSym(hint);
  const mx = ctx.useHelper(HELPER_FNV1A_MIX);
  const NM = options.maxResidentNodes;
  const ks = fresh('ks');
  const cs = fresh('cs');
  const ps = fresh('ps');
  const cnt = fresh('cnt');
  const na = fresh('na');
  const nr = fresh('nr');
  const ne = fresh('ne');
  const table = (idSym: SymId): JsExpr => index(id(options.P), id(idSym));
  const A = (
    op: '=' | '+=' | '-=' | '^=',
    target: JsExpr,
    value: JsExpr,
  ): JsStmt => assignStmt(target, value, op);

  const fi = fresh('fi');
  const fiK = fresh('fk');
  const fiO = fresh('fio');
  const fiI = fresh('fii');
  const find = decl(fi, fn([fiK], [
    decl(fiO, un('-', lit(1)), 'let'),
    forRange(fiI, lit(0), bin('<', id(fiI), id(cnt)), increment(fiI), [
      ifStmt(bin('===', index(id(ks), id(fiI)), id(fiK)), [
        A('=', id(fiO), id(fiI)),
        js.breakStmt(),
      ]),
    ]),
    ret(id(fiO)),
  ], true));

  const mv = fresh('mvs');
  const mvI = fresh('mvi');
  const mvJ = fresh('mvj');
  const mvK = fresh('mvk');
  const mvC = fresh('mvc');
  const mvP = fresh('mvp');
  const move = decl(mv, fn([mvI], [
    decl(mvK, index(id(ks), id(mvI))),
    decl(mvC, index(id(cs), id(mvI))),
    decl(mvP, index(id(ps), id(mvI))),
    forRange(mvJ, id(mvI), bin('<', bin('+', id(mvJ), lit(1)), id(cnt)), increment(mvJ), [
      A('=', index(id(ks), id(mvJ)), index(id(ks), bin('+', id(mvJ), lit(1)))),
      A('=', index(id(cs), id(mvJ)), index(id(cs), bin('+', id(mvJ), lit(1)))),
      A('=', index(id(ps), id(mvJ)), index(id(ps), bin('+', id(mvJ), lit(1)))),
    ]),
    A('=', index(id(ks), bin('-', id(cnt), lit(1))), id(mvK)),
    A('=', index(id(cs), bin('-', id(cnt), lit(1))), id(mvC)),
    A('=', index(id(ps), bin('-', id(cnt), lit(1))), id(mvP)),
  ], true));

  const rm = fresh('rme');
  const rmI = fresh('rmi');
  const rmJ = fresh('rmj');
  const remove = decl(rm, fn([rmI], [
    forRange(rmJ, id(rmI), bin('<', bin('+', id(rmJ), lit(1)), id(cnt)), increment(rmJ), [
      A('=', index(id(ks), id(rmJ)), index(id(ks), bin('+', id(rmJ), lit(1)))),
      A('=', index(id(cs), id(rmJ)), index(id(cs), bin('+', id(rmJ), lit(1)))),
      A('=', index(id(ps), id(rmJ)), index(id(ps), bin('+', id(rmJ), lit(1)))),
    ]),
    A('=', id(cnt), bin('-', id(cnt), lit(1))),
  ], true));

  const ins = fresh('ins');
  const insK = fresh('ik');
  const insC = fresh('ic');
  const insP = fresh('ip');
  const insert = decl(ins, fn([insK, insC, insP], [
    A('=', index(id(ks), id(cnt)), id(insK)),
    A('=', index(id(cs), id(cnt)), id(insC)),
    A('=', index(id(ps), id(cnt)), id(insP)),
    A('=', id(cnt), bin('+', id(cnt), lit(1))),
  ], true));

  const nv = fresh('nv');
  const nvI = fresh('nvi');
  const nvJ = fresh('nvj');
  const nvV = fresh('nvv');
  const evict = decl(nv, fn([], [
    whileStmt(bin('>', id(cnt), lit(NM)), [
      decl(nvV, un('-', lit(1)), 'let'),
      forRange(nvI, lit(0), bin('<', id(nvI), id(cnt)), increment(nvI), [
        ifStmt(bin('===', index(id(ps), id(nvI)), lit(0)), [
          A('=', id(nvV), id(nvI)),
          js.breakStmt(),
        ]),
      ]),
      ifStmt(bin('===', id(nvV), un('-', lit(1))), [ret()]),
      forRange(
        nvJ,
        lit(0),
        bin('<', id(nvJ), prop(index(id(cs), id(nvV)), 'length')),
        increment(nvJ),
        [A('=', index(index(id(cs), id(nvV)), id(nvJ)), lit(0))],
      ),
      expr(call(id(rm), [id(nvV)])),
    ]),
  ], true));

  const nu = fresh('nu');
  const nuId = fresh('id');
  const nuK = fresh('k');
  const ns = fresh('ns');
  const nd = fresh('nd');
  const code = fresh('cd');
  const copyI = fresh('ci');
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
    decl(code, newExpr(global('Uint16Array'), [prop(prop(id(nd), 'c'), 'length')]), 'let'),
    forRange(copyI, lit(0), bin('<', id(copyI), prop(prop(id(nd), 'c'), 'length')), increment(copyI), [
      A('=', index(id(code), id(copyI)), index(prop(id(nd), 'c'), id(copyI))),
    ]),
    ifStmt(un('!', prop(id(nd), 'l')), [ret(id(code))]),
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
              ...(options.rolling === true
                ? [
                    ifStmt(bin('>', prop(id(hp), 'length'), lit(3)), [
                      A('=', id(pd), call(id(mx), [id(pd), index(id(hp), lit(3))])),
                    ]),
                  ]
                : []),
              A('=', id(pd), call(id(mx), [
                id(pd),
                prop(index(id(hp), lit(2)), 'length'),
              ])),
              forRange(
                b,
                lit(0),
                bin(
                  '<',
                  id(b),
                  prop(index(id(hp), lit(2)), 'length'),
                ),
                increment(b),
                [
                  A('=', id(pd), call(id(mx), [
                    id(pd),
                    index(
                      index(id(hp), lit(2)),
                      id(b),
                    ),
                  ])),
                ],
              ),
            ]),
          ]),
        ]),
      ],
      [
        A(
          '=',
          id(pd),
          options.computeKeys === true && options.keyChain !== undefined
            ? index(
                call(id(ctx.useHelperGroup(options.keyChain)._kf!), [id(nuId)]),
                id(nuK),
              )
            : prop(index(id(ns), bin('-', id(nuK), lit(1))), 'd'),
        ),
      ],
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
      A('=', index(id(o), id(i)), bin('^', index(prop(id(nd), 'c'), id(i)), bin('&', id(st), lit(65535)))),
    ]),
    ret(id(o)),
  ];

  const naId = fresh('id');
  const naK = fresh('k');
  const naKey = fresh('key');
  const naIdx = fresh('ix');
  const naCode = fresh('cd');
  const naBody: JsStmt[] = [
    decl(naKey, bin('+', bin('*', id(naId), lit(65536)), id(naK))),
    decl(naIdx, call(id(fi), [id(naKey)])),
    ifStmt(bin('!==', id(naIdx), un('-', lit(1))), [
      decl(naCode, index(id(cs), id(naIdx))),
      A('=', index(id(ps), id(naIdx)), bin('+', index(id(ps), id(naIdx)), lit(1))),
      expr(call(id(mv), [id(naIdx)])),
      expr(call(id(nv), [])),
      ret(id(naCode)),
    ]),
    decl(naCode, call(id(nu), [id(naId), id(naK)])),
    expr(call(id(ins), [id(naKey), id(naCode), lit(1)])),
    expr(call(id(nv), [])),
    ret(id(naCode)),
  ];

  const nrId = fresh('id');
  const nrK = fresh('k');
  const nrKey = fresh('key');
  const nrIdx = fresh('ix');
  const nrBody: JsStmt[] = [
    decl(nrKey, bin('+', bin('*', id(nrId), lit(65536)), id(nrK))),
    decl(nrIdx, call(id(fi), [id(nrKey)])),
    ifStmt(bin('===', id(nrIdx), un('-', lit(1))), [ret()]),
    ifStmt(bin('>', index(id(ps), id(nrIdx)), lit(0)), [
      A('=', index(id(ps), id(nrIdx)), bin('-', index(id(ps), id(nrIdx)), lit(1))),
    ]),
    expr(call(id(nv), [])),
  ];

  const neId = fresh('id');
  const neK = fresh('k');
  const neKey = fresh('key');
  const neIdx = fresh('ix');
  const neCode = fresh('cd');
  const neBody: JsStmt[] = [
    decl(neKey, bin('+', bin('*', id(neId), lit(65536)), id(neK))),
    decl(neIdx, call(id(fi), [id(neKey)])),
    ifStmt(bin('!==', id(neIdx), un('-', lit(1))), [
      decl(neCode, index(id(cs), id(neIdx))),
      expr(call(id(mv), [id(neIdx)])),
      ret(id(neCode)),
    ]),
    decl(neCode, call(id(nu), [id(neId), id(neK)])),
    expr(call(id(ins), [id(neKey), id(neCode), lit(1)])),
    ret(id(neCode)),
  ];

  return {
    symbols: { _na: na, _nr: nr, _ne: ne },
    stmts: [
      decl(ks, array([])),
      decl(cs, array([])),
      decl(ps, array([])),
      decl(cnt, lit(0), 'let'),
      find,
      move,
      remove,
      insert,
      evict,
      decl(nu, fn([nuId, nuK], nuBody)),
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
  /** Fold 2-lane hop keys into the chain (`V2-8c`). */
  readonly rolling?: boolean;
  /** `_hf` helper group; compares `fn.eh` when the wire carries it. */
  readonly poison?: RuntimeHelperGroupDef;
}

/**
 * `INV-C1` verifier (`V2-7c-2b-5`). Folds the chaos edge table (when present)
 * and every node's engine, code and permutation into one FNV-1a digest.
 */
export function buildIntegrityHelper(
  ctx: RuntimeBuildContext,
  options: IntegrityHelperOptions,
): RuntimeHelperBuild {
  const fresh = (hint?: string): SymId => ctx.freshSym(hint);
  const mx = ctx.useHelper(HELPER_FNV1A_MIX);
  const V = fresh('V');
  const vf = fresh('vf');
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
            ...(options.rolling === true
              ? [
                  ifStmt(bin('>', prop(id(hp), 'length'), lit(3)), [
                    A('=', id(h), call(id(mx), [id(h), index(id(hp), lit(3))])),
                  ]),
                ]
              : []),
            A('=', id(h), call(id(mx), [
              id(h),
              prop(index(id(hp), lit(2)), 'length'),
            ])),
            forRange(
              b,
              lit(0),
              bin(
                '<',
                id(b),
                prop(index(id(hp), lit(2)), 'length'),
              ),
              increment(b),
              [
                A('=', id(h), call(id(mx), [
                  id(h),
                  index(
                    index(id(hp), lit(2)),
                    id(b),
                  ),
                ])),
              ],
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
    ...(options.poison === undefined
      ? []
      : [
          ifStmt(
            bin(
              '&&',
              bin(
                '!==',
                prop(index(id(options.P), id(idF)), 'eh'),
                un('void', lit(0)),
              ),
              bin(
                '!==',
                prop(index(id(options.P), id(idF)), 'eh'),
                call(id(ctx.useHelperGroup(options.poison)._hf!), [id(idF)]),
              ),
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
    A('=', index(id(V), id(idF)), lit(1)),
  );

  return {
    symbols: { _V: V, _vf: vf },
    stmts: [
      decl(V, newExpr(global('Uint8Array'), [prop(id(options.P), 'length')])),
      decl(vf, fn([idF], body)),
    ],
  };
}

export interface KeyChainHelperOptions {
  readonly P: SymId;
  /** Fold 2-lane hop keys into the chain (`V2-8c`). */
  readonly rolling?: boolean;
}

/** Per-function `K[0..N]` cache (`V2-8c` c-3). */
export function buildKeyChainHelper(
  ctx: RuntimeBuildContext,
  options: KeyChainHelperOptions,
): RuntimeHelperBuild {
  const fresh = (hint?: string): SymId => ctx.freshSym(hint);
  const mx = ctx.useHelper(HELPER_FNV1A_MIX);
  const KC = fresh('KC');
  const kf = fresh('kf');
  const fid = fresh('id');
  const c = fresh('c');
  const ns = fresh('ns');
  const h = fresh('h');
  const x = fresh('x');
  const nd = fresh('nd');
  const y = fresh('y');
  const e = fresh('e');
  const j = fresh('j');
  const ed = fresh('ed');
  const hp = fresh('hp');
  const b = fresh('b');
  const i = fresh('i');
  const k = fresh('k');
  const mix = (value: JsExpr): JsStmt =>
    assignStmt(id(h), call(id(mx), [id(h), value]));
  const table = (): JsExpr => index(id(options.P), id(fid));
  const body: JsStmt[] = [
    decl(c, index(id(KC), id(fid)), 'let'),
    ifStmt(bin('!==', id(c), un('void', lit(0))), [ret(id(c))]),
    decl(ns, prop(table(), 'n')),
    decl(h, lit(FNV_OFFSET_BASIS), 'let'),
    decl(x, prop(table(), 'x')),
    ifStmt(
      bin(
        '&&',
        bin('!==', id(x), un('void', lit(0))),
        bin('>', prop(id(x), 'length'), lit(0)),
      ),
      [
        mix(prop(id(x), 'length')),
        forRange(e, lit(0), bin('<', id(e), prop(id(x), 'length')), increment(e), [
          decl(ed, index(id(x), id(e))),
          mix(prop(id(ed), 'length')),
          forRange(j, lit(0), bin('<', id(j), prop(id(ed), 'length')), increment(j), [
            decl(hp, index(id(ed), id(j))),
            mix(index(id(hp), lit(0))),
            mix(index(id(hp), lit(1))),
            ...(options.rolling === true
              ? [
                  ifStmt(bin('>', prop(id(hp), 'length'), lit(3)), [
                    mix(index(id(hp), lit(3))),
                  ]),
                ]
              : []),
            mix(prop(index(id(hp), lit(2)), 'length')),
            forRange(
              b,
              lit(0),
              bin('<', id(b), prop(index(id(hp), lit(2)), 'length')),
              increment(b),
              [mix(index(index(id(hp), lit(2)), id(b)))],
            ),
          ]),
        ]),
      ],
    ),
    assignStmt(id(c), array([id(h)])),
    forRange(k, lit(0), bin('<', id(k), prop(id(ns), 'length')), increment(k), [
      decl(nd, index(id(ns), id(k))),
      mix(bin('|', prop(id(nd), 'e'), lit(0))),
      mix(prop(prop(id(nd), 'c'), 'length')),
      forRange(i, lit(0), bin('<', id(i), prop(prop(id(nd), 'c'), 'length')), increment(i), [
        mix(index(prop(id(nd), 'c'), id(i))),
      ]),
      decl(y, prop(id(nd), 'y')),
      mix(
        cond(
          bin('===', id(y), un('void', lit(0))),
          lit(0),
          prop(id(y), 'length'),
        ),
      ),
      ifStmt(bin('!==', id(y), un('void', lit(0))), [
        forRange(i, lit(0), bin('<', id(i), prop(id(y), 'length')), increment(i), [
          mix(index(id(y), id(i))),
        ]),
      ]),
      assignStmt(index(id(c), bin('+', id(k), lit(1))), id(h)),
    ]),
    assignStmt(index(id(KC), id(fid)), id(c)),
    ret(id(c)),
  ];
  return {
    symbols: { _kf: kf },
    stmts: [decl(KC, array([])), decl(kf, fn([fid], body))],
  };
}

export interface PoisonHelperOptions {
  readonly P: SymId;
  readonly keyChain: RuntimeHelperGroupDef;
}

/** `H_full_live` cache (`V2-8c` c-3); folds handlers then constants. */
export function buildPoisonHelper(
  ctx: RuntimeBuildContext,
  options: PoisonHelperOptions,
): RuntimeHelperBuild {
  const fresh = (hint?: string): SymId => ctx.freshSym(hint);
  const mx = ctx.useHelper(HELPER_FNV1A_MIX);
  const kf = ctx.useHelperGroup(options.keyChain)._kf!;
  const HF = fresh('HF');
  const fc = fresh('fc');
  const hf = fresh('hf');
  const h = fresh('h');
  const v = fresh('v');
  const t = fresh('t');
  const n = fresh('n');
  const j = fresh('j');
  const fid = fresh('id');
  const c = fresh('c');
  const ks = fresh('ks');
  const ns = fresh('ns');
  const k = fresh('k');
  const hd = fresh('hd');
  const e = fresh('e');
  const kc = fresh('kc');
  const mix = (value: JsExpr): JsStmt =>
    assignStmt(id(h), call(id(mx), [id(h), value]));
  const tagged = (tag: number): JsStmt =>
    ret(call(id(mx), [id(h), lit(tag)]));
  const fcBody: JsStmt[] = [
    ifStmt(bin('===', id(v), un('void', lit(0))), [tagged(0)]),
    ifStmt(bin('===', id(v), lit(null)), [tagged(1)]),
    ifStmt(bin('===', id(v), lit(false)), [tagged(2)]),
    ifStmt(bin('===', id(v), lit(true)), [tagged(3)]),
    decl(t, un('typeof', id(v)), 'let'),
    ifStmt(bin('===', id(t), lit('object')), [
      ifStmt(
        bin(
          '&&',
          bin('===', prop(id(v), 'z'), lit(1)),
          bin('!==', prop(id(v), 'b'), un('void', lit(0))),
        ),
        [
          mix(lit(10)),
          mix(bin('>>>', prop(id(v), 'm'), lit(0))),
          mix(prop(prop(id(v), 'b'), 'length')),
          forRange(
            j,
            lit(0),
            bin('<', id(j), prop(prop(id(v), 'b'), 'length')),
            increment(j),
            [mix(index(prop(id(v), 'b'), id(j)))],
          ),
          ret(id(h)),
        ],
      ),
      tagged(12),
    ]),
    ifStmt(bin('===', id(t), lit('number')), [
      ifStmt(bin('!==', id(v), id(v)), [tagged(6)]),
      ifStmt(bin('===', id(v), lit(Infinity)), [tagged(7)]),
      ifStmt(bin('===', id(v), lit(-Infinity)), [tagged(8)]),
      ifStmt(
        bin(
          '&&',
          bin('===', id(v), lit(0)),
          bin('<', bin('/', lit(1), id(v)), lit(0)),
        ),
        [tagged(5)],
      ),
      decl(n, bin('|', id(v), lit(0)), 'let'),
      ifStmt(bin('===', id(n), id(v)), [
        mix(lit(4)),
        ret(call(id(mx), [id(h), bin('>>>', id(n), lit(0))])),
      ]),
      tagged(9),
    ]),
    ifStmt(bin('===', id(t), lit('string')), [
      mix(lit(13)),
      ret(call(id(mx), [id(h), prop(id(v), 'length')])),
    ]),
    ifStmt(bin('===', id(t), lit('bigint')), [tagged(11)]),
    tagged(12),
  ];
  const table = (): JsExpr => index(id(options.P), id(fid));
  const hfBody: JsStmt[] = [
    decl(c, index(id(HF), id(fid)), 'let'),
    ifStmt(bin('!==', id(c), un('void', lit(0))), [ret(id(c))]),
    decl(ks, call(id(kf), [id(fid)])),
    decl(
      h,
      index(id(ks), bin('-', prop(id(ks), 'length'), lit(1))),
      'let',
    ),
    decl(ns, prop(table(), 'n')),
    forRange(k, lit(0), bin('<', id(k), prop(id(ns), 'length')), increment(k), [
      decl(hd, prop(index(id(ns), id(k)), 'h')),
      mix(
        cond(
          bin('===', id(hd), un('void', lit(0))),
          lit(0),
          prop(id(hd), 'length'),
        ),
      ),
      ifStmt(bin('!==', id(hd), un('void', lit(0))), [
        forRange(j, lit(0), bin('<', id(j), prop(id(hd), 'length')), increment(j), [
          decl(e, index(id(hd), id(j))),
          mix(index(id(e), lit(0))),
          mix(index(id(e), lit(1))),
          mix(index(id(e), lit(2))),
          mix(index(id(e), lit(3))),
          mix(
            cond(
              bin('>', prop(id(e), 'length'), lit(4)),
              index(id(e), lit(4)),
              lit(-1),
            ),
          ),
        ]),
      ]),
    ]),
    forRange(k, lit(0), bin('<', id(k), prop(id(ns), 'length')), increment(k), [
      decl(kc, prop(index(id(ns), id(k)), 'k')),
      mix(prop(id(kc), 'length')),
      forRange(j, lit(0), bin('<', id(j), prop(id(kc), 'length')), increment(j), [
        assignStmt(id(h), call(id(fc), [id(h), index(id(kc), id(j))])),
      ]),
    ]),
    assignStmt(index(id(HF), id(fid)), id(h)),
    ret(id(h)),
  ];
  return {
    symbols: { _hf: hf },
    stmts: [
      decl(HF, array([])),
      decl(fc, fn([h, v], fcBody)),
      decl(hf, fn([fid], hfBody)),
    ],
  };
}

/** Lazily decodes a `{ z:1, m, b }` constant record and memoizes the text. */
export function buildConstRecordHelper(
  ctx: RuntimeBuildContext,
  palette: string,
): RuntimeHelperBuild {
  const fresh = (hint?: string): SymId => ctx.freshSym(hint);
  const xor = ctx.useHelper(HELPER_XOR_STREAM);
  const rc = fresh('rc');
  const f = fresh('f');
  const i = fresh('i');
  const v = fresh('v');
  const bb = fresh('bb');
  const j = fresh('j');
  const text = fresh('text');
  const A = fresh('A');
  const body: JsStmt[] = [
    decl(v, index(prop(id(f), 'k'), id(i)), 'let'),
    ifStmt(
      bin(
        '||',
        bin('===', id(v), un('void', lit(0))),
        bin(
          '||',
          bin('===', id(v), lit(null)),
          bin(
            '||',
            bin('!==', un('typeof', id(v)), lit('object')),
            bin('!==', prop(id(v), 'z'), lit(1)),
          ),
        ),
      ),
      [ret(id(v))],
    ),
    ifStmt(bin('!==', prop(id(v), 't'), un('void', lit(0))), [ret(prop(id(v), 't'))]),
    decl(bb, newExpr(global('Uint8Array'), [prop(prop(id(v), 'b'), 'length')])),
    forRange(j, lit(0), bin('<', id(j), prop(prop(id(v), 'b'), 'length')), increment(j), [
      assignStmt(index(id(bb), id(j)), index(prop(id(v), 'b'), id(j))),
    ]),
    expr(call(id(xor), [id(bb), prop(id(v), 'm'), lit(0x6d2b79f5)])),
    decl(text, lit(''), 'let'),
    forRange(
      j,
      lit(0),
      bin('<', bin('+', id(j), lit(1)), prop(id(bb), 'length')),
      assign(id(j), lit(2), '+='),
      [
        assignStmt(
          id(text),
          index(
            id(A),
            bin(
              '|',
              index(id(bb), id(j)),
              bin('<<', index(id(bb), bin('+', id(j), lit(1))), lit(8)),
            ),
          ),
          '+=',
        ),
      ],
    ),
    assignStmt(prop(id(v), 't'), id(text)),
    ret(id(text)),
  ];
  return {
    symbols: { _rc: rc },
    stmts: [decl(A, lit(palette)), decl(rc, fn([f, i], body))],
  };
}
