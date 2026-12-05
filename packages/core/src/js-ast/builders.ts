import type { JsAssign, JsExpr, JsStmt, SymId } from './nodes.js';

/**
 * Shared constructors for JsAst trees. Emitters compose these instead of
 * repeating object literals, so a node shape change lands in one place.
 */
export const js = {
  id: (sym: SymId): JsExpr => ({ kind: 'id', sym }),
  global: (name: string): JsExpr => ({ kind: 'global', name }),
  lit: (value: string | number | boolean | null | bigint | undefined): JsExpr => ({
    kind: 'lit',
    value,
  }),
  void0: (): JsExpr => ({ kind: 'unary', op: 'void', arg: { kind: 'lit', value: 0 } }),
  bin: (op: string, left: JsExpr, right: JsExpr): JsExpr => ({
    kind: 'bin',
    op,
    left,
    right,
  }),
  i32: (expr: JsExpr): JsExpr => ({
    kind: 'bin',
    op: '|',
    left: expr,
    right: { kind: 'lit', value: 0 },
  }),
  u32: (expr: JsExpr): JsExpr => ({
    kind: 'bin',
    op: '>>>',
    left: expr,
    right: { kind: 'lit', value: 0 },
  }),
  un: (op: '!' | '~' | '+' | '-' | 'typeof' | 'void', arg: JsExpr): JsExpr => ({
    kind: 'unary',
    op,
    arg,
  }),
  cond: (test: JsExpr, cons: JsExpr, alt: JsExpr): JsExpr => ({
    kind: 'cond',
    test,
    cons,
    alt,
  }),
  call: (callee: JsExpr, args: readonly JsExpr[] = []): JsExpr => ({
    kind: 'call',
    callee,
    args,
  }),
  newExpr: (callee: JsExpr, args: readonly JsExpr[] = []): JsExpr => ({
    kind: 'new',
    callee,
    args,
  }),
  prop: (obj: JsExpr, prop: string): JsExpr => ({ kind: 'raw_prop', obj, prop }),
  index: (obj: JsExpr, index: JsExpr): JsExpr => ({ kind: 'index', obj, index }),
  array: (elements: readonly JsExpr[] = []): JsExpr => ({ kind: 'array', elements }),
  object: (
    props: readonly { readonly key: string; readonly value: JsExpr }[] = [],
  ): JsExpr => ({ kind: 'object', props }),
  assign: (target: JsExpr, value: JsExpr, op: JsAssign['op'] = '='): JsExpr => ({
    kind: 'assign',
    op,
    target,
    value,
  }),
  fn: (
    params: readonly SymId[],
    body: readonly JsStmt[],
    opts?: { isArrow?: boolean; isGenerator?: boolean; rest?: SymId; name?: string },
  ): JsExpr => ({ kind: 'fn', params, body, ...opts }),

  exprStmt: (expr: JsExpr): JsStmt => ({ kind: 'expr', expr }),
  assignStmt: (target: JsExpr, value: JsExpr, op: JsAssign['op'] = '='): JsStmt => ({
    kind: 'expr',
    expr: { kind: 'assign', op, target, value },
  }),
  constDecl: (sym: SymId, init?: JsExpr): JsStmt => ({
    kind: 'decl',
    declKind: 'const',
    bindings: [init === undefined ? { sym } : { sym, init }],
  }),
  letDecl: (sym: SymId, init?: JsExpr): JsStmt => ({
    kind: 'decl',
    declKind: 'let',
    bindings: [init === undefined ? { sym } : { sym, init }],
  }),
  block: (stmts: readonly JsStmt[]): JsStmt => ({ kind: 'block', stmts }),
  ifStmt: (test: JsExpr, cons: readonly JsStmt[], alt?: readonly JsStmt[]): JsStmt => ({
    kind: 'if',
    test,
    cons,
    ...(alt === undefined ? {} : { alt }),
  }),
  whileStmt: (test: JsExpr, body: readonly JsStmt[]): JsStmt => ({
    kind: 'while',
    test,
    body,
  }),
  forInf: (body: readonly JsStmt[]): JsStmt => ({ kind: 'for_inf', body }),
  forRange: (
    iterSym: SymId,
    init: JsExpr,
    test: JsExpr,
    step: JsExpr,
    body: readonly JsStmt[],
  ): JsStmt => ({ kind: 'for_range', iterSym, init, test, step, body }),
  tryStmt: (
    block: readonly JsStmt[],
    catchParam?: SymId,
    catchBlock?: readonly JsStmt[],
    finalizer?: readonly JsStmt[],
  ): JsStmt => ({
    kind: 'try',
    block,
    ...(catchParam === undefined ? {} : { catchParam }),
    ...(catchBlock === undefined ? {} : { catchBlock }),
    ...(finalizer === undefined ? {} : { finalizer }),
  }),
  ret: (arg?: JsExpr): JsStmt => (arg === undefined ? { kind: 'return' } : { kind: 'return', arg }),
  throwStmt: (arg: JsExpr): JsStmt => ({ kind: 'throw', arg }),
  breakStmt: (): JsStmt => ({ kind: 'break' }),
  continueStmt: (): JsStmt => ({ kind: 'continue' }),
  inc: (sym: SymId): JsExpr => ({
    kind: 'assign',
    op: '=',
    target: { kind: 'id', sym },
    value: { kind: 'bin', op: '+', left: { kind: 'id', sym }, right: { kind: 'lit', value: 1 } },
  }),
} as const;
