import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import {
  createRuntimeBuildSession,
  createSymbolArena,
  printExpression,
  printProgram,
  type JsExpr,
  type JsStmt,
  type RuntimeHelperGroupDef,
  type SymId,
} from '../src/js-ast/index.js';

/**
 * `V2-1` hygiene tests: the printer must re-parse without errors, preserve
 * operator grouping, and the helper graph must emit dependencies once.
 */

const bin = (op: string, left: JsExpr, right: JsExpr): JsExpr => ({
  kind: 'bin',
  op,
  left,
  right,
});
const lit = (value: string | number | boolean | null | bigint | undefined): JsExpr => ({
  kind: 'lit',
  value,
});
const id = (sym: SymId): JsExpr => ({ kind: 'id', sym });

function fixtureStatements(arena: ReturnType<typeof createSymbolArena>): JsStmt[] {
  const x = arena.fresh();
  const i = arena.fresh();
  const err = arena.fresh();
  const loop = arena.fresh();
  const arrow = arena.fresh();
  const generator = arena.fresh();
  const seq = arena.fresh();

  const generatorFn: JsExpr = {
    kind: 'fn',
    params: [arena.fresh()],
    body: [{ kind: 'return', arg: id(x) }],
    isGenerator: true,
  };
  const body: JsStmt[] = [
    { kind: 'decl', declKind: 'const', bindings: [{ sym: x, init: lit(1) }] },
    {
      kind: 'expr',
      expr: {
        kind: 'call',
        callee: { kind: 'raw_prop', obj: { kind: 'global', name: 'console' }, prop: 'log' },
        args: [
          id(x),
          lit('text'),
          lit(10n),
          lit(undefined),
          lit(null),
          lit(true),
        ],
      },
    },
    {
      kind: 'if',
      test: id(x),
      cons: [{ kind: 'expr', expr: { kind: 'assign', op: '=', target: id(x), value: lit(2) } }],
      alt: [{ kind: 'expr', expr: { kind: 'assign', op: '??=', target: id(x), value: lit(3) } }],
    },
    {
      kind: 'for_range',
      iterSym: i,
      init: lit(0),
      test: bin('<', id(i), lit(4)),
      step: bin('+', id(i), lit(1)),
      body: [
        { kind: 'if', test: id(i), cons: [{ kind: 'continue' }] },
        { kind: 'expr', expr: { kind: 'call', callee: { kind: 'raw_prop', obj: { kind: 'global', name: 'Math' }, prop: 'abs' }, args: [id(i)] } },
      ],
    },
    { kind: 'for_inf', body: [{ kind: 'break' }] },
    { kind: 'while', test: { kind: 'unary', op: '!', arg: id(loop) }, body: [{ kind: 'break' }] },
    {
      kind: 'switch',
      disc: id(x),
      cases: [
        { tests: [lit(1), lit(2)], body: [{ kind: 'expr', expr: lit('one') }] },
        { tests: [lit(3)], body: [{ kind: 'expr', expr: lit(3) }] },
      ],
      defaultBody: [{ kind: 'expr', expr: lit('other') }],
    },
    {
      kind: 'try',
      block: [
        {
          kind: 'throw',
          arg: { kind: 'new', callee: { kind: 'global', name: 'Error' }, args: [lit('boom')] },
        },
      ],
      catchParam: err,
      catchBlock: [{ kind: 'expr', expr: { kind: 'call', callee: { kind: 'raw_prop', obj: { kind: 'global', name: 'console' }, prop: 'error' }, args: [id(err)] } }],
      finalizer: [{ kind: 'expr', expr: lit('done') }],
    },
    {
      kind: 'expr',
      expr: { kind: 'assign', op: '=', target: id(arrow), value: { kind: 'fn', params: [arena.fresh()], body: [{ kind: 'return', arg: lit(1) }], isArrow: true } },
    },
    {
      kind: 'expr',
      expr: { kind: 'assign', op: '=', target: id(generator), value: generatorFn },
    },
    {
      kind: 'expr',
      expr: { kind: 'assign', op: '=', target: id(seq), value: { kind: 'seq', exprs: [lit(1), lit(2)] } },
    },
    { kind: 'expr', expr: { kind: 'regexp', pattern: 'a+b', flags: 'gi' } },
    { kind: 'debugger' },
    { kind: 'empty' },
    { kind: 'return', arg: bin('??', id(x), bin('||', lit(1), lit(2))) },
  ];
  return body;
}

describe('js-ast printer (V2-1)', () => {
  it('prints a program that re-parses without errors', () => {
    const arena = createSymbolArena(7);
    const fnSym = arena.fresh();
    const fn: JsExpr = { kind: 'fn', params: [arena.fresh()], body: fixtureStatements(arena) };
    const program: JsStmt[] = [
      { kind: 'decl', declKind: 'const', bindings: [{ sym: fnSym, init: fn }] },
      { kind: 'expr', expr: { kind: 'call', callee: id(fnSym), args: [] } },
      {
        kind: 'decl',
        declKind: 'const',
        bindings: [
          {
            sym: arena.fresh(),
            init: { kind: 'object', props: [{ key: '__proto__', value: lit(1) }, { key: 'not valid', value: lit(2) }] },
          },
        ],
      },
    ];
    const code = printProgram(program, arena);
    const parsed = parseSync('js-ast.mjs', code, { sourceType: 'module' });
    expect(parsed.errors).toEqual([]);
  });

  it('derives parentheses from precedence and associativity', () => {
    const arena = createSymbolArena(1);
    const a = arena.fresh();
    const b = arena.fresh();
    const c = arena.fresh();
    const n = (sym: SymId): string => arena.nameOf(sym);

    expect(printExpression(bin('*', bin('+', id(a), id(b)), id(c)), arena)).toBe(
      `(${n(a)} + ${n(b)}) * ${n(c)}`,
    );
    expect(printExpression(bin('+', id(a), bin('*', id(b), id(c))), arena)).toBe(
      `${n(a)} + ${n(b)} * ${n(c)}`,
    );
    expect(printExpression(bin('-', id(a), bin('-', id(b), id(c))), arena)).toBe(
      `${n(a)} - (${n(b)} - ${n(c)})`,
    );
    expect(printExpression(bin('??', id(a), bin('||', id(b), id(c))), arena)).toBe(
      `${n(a)} ?? (${n(b)} || ${n(c)})`,
    );
    expect(printExpression(bin('||', bin('??', id(a), id(b)), id(c)), arena)).toBe(
      `(${n(a)} ?? ${n(b)}) || ${n(c)}`,
    );
    expect(printExpression({ kind: 'unary', op: '-', arg: { kind: 'unary', op: '-', arg: id(a) } }, arena)).toBe(
      `- -${n(a)}`,
    );
    expect(printExpression(bin('**', { kind: 'unary', op: '-', arg: id(a) }, id(b)), arena)).toBe(
      `(-${n(a)}) ** ${n(b)}`,
    );
  });

  it('prints literals without losing identity', () => {
    expect(printExpression(lit(undefined), createSymbolArena(1))).toBe('void 0');
    expect(printExpression(lit(-0), createSymbolArena(1))).toBe('-0');
    expect(printExpression(lit(Number.NaN), createSymbolArena(1))).toBe('NaN');
    expect(printExpression(lit(12n), createSymbolArena(1))).toBe('12n');
    expect(printExpression(lit('a"b'), createSymbolArena(1))).toBe('"a\\"b"');
    expect(
      printExpression(
        { kind: 'object', props: [{ key: '__proto__', value: lit(1) }] },
        createSymbolArena(1),
      ),
    ).toBe('{ ["__proto__"]: 1 }');
  });

  it('allocates deterministic, unique symbols', () => {
    const left = createSymbolArena(11);
    const right = createSymbolArena(11);
    expect(left.nameOf(left.fresh())).toBe(right.nameOf(right.fresh()));
    const arena = createSymbolArena(3);
    const names = new Set<string>();
    for (let index = 0; index < 256; index++) names.add(arena.nameOf(arena.fresh()));
    expect(names.size).toBe(256);
    for (const name of names) expect(/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)).toBe(true);
  });
});

describe('runtime build context (V2-1)', () => {
  it('captures an intrinsic path once', () => {
    const session = createRuntimeBuildSession({ seed: 1 });
    const first = session.context.captureIntrinsic(['Map', 'prototype', 'get']);
    const second = session.context.captureIntrinsic(['Map', 'prototype', 'get']);
    expect(second).toBe(first);
    const code = printProgram(session.topStatements(), session.arena);
    expect(code.match(/Map\.prototype\.get/g)).toHaveLength(1);
  });

  it('emits helper dependencies once in topological order', () => {
    const session = createRuntimeBuildSession({ seed: 1 });
    const depSym = session.arena.fresh();
    const dep: RuntimeHelperGroupDef<{ readonly fn: SymId }> = {
      id: 'dep',
      build: () => ({
        exports: { fn: depSym },
        stmts: [{ kind: 'decl', declKind: 'const' as const, bindings: [{ sym: depSym, init: lit(1) }] }],
      }),
    };
    const parentSym = session.arena.fresh();
    const parent: RuntimeHelperGroupDef<{ readonly fn: SymId }> = {
      id: 'parent',
      requires: [dep],
      build: () => ({
        exports: { fn: parentSym },
        stmts: [{ kind: 'decl', declKind: 'const' as const, bindings: [{ sym: parentSym, init: id(depSym) }] }],
      }),
    };
    session.registerHelper(dep);
    session.registerHelper(parent);
    expect(session.context.useHelper(parent)).toBe(parentSym);
    expect(session.context.useHelper(dep)).toBe(depSym);
    const stmts = session.topStatements();
    expect(stmts).toHaveLength(2);
    expect(stmts[0]).toMatchObject({ kind: 'decl', bindings: [{ sym: depSym }] });
    expect(stmts[1]).toMatchObject({ kind: 'decl', bindings: [{ sym: parentSym }] });
  });

  it('exposes the constant and Int32 interceptors', () => {
    const session = createRuntimeBuildSession({ seed: 1 });
    const frame = {
      ctx: session.arena.fresh(),
      exec: session.arena.fresh(),
      frames: session.arena.fresh(),
      frame: session.arena.fresh(),
      slots: session.arena.fresh(),
      code: session.arena.fresh(),
      consts: session.arena.fresh(),
      pc: session.arena.fresh(),
      thisVal: session.arena.fresh(),
    };
    const readText = printExpression(session.context.readConst(frame, lit(3)), session.arena);
    expect(readText).toBe(`${session.arena.nameOf(frame.consts)}[3]`);

    const lhs = id(session.arena.fresh());
    const rhs = id(session.arena.fresh());
    const add = printExpression(session.context.emitInt32Binary('ADD_I32', lhs, rhs), session.arena);
    expect(add).toContain('+');
    expect(add).toContain('| 0');
    const xor = printExpression(session.context.emitInt32Binary('BIT_XOR', lhs, rhs), session.arena);
    expect(xor).toContain('^');
  });
});
