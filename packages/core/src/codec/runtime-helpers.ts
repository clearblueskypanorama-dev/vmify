import type { JsExpr, JsStmt, SymId } from '../js-ast/nodes.js';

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
