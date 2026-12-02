import * as eslintScope from 'eslint-scope';
import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { analyzeScopes, type ScopeGraph } from '../src/ir/scope.js';

/**
 * Differential oracle for the scope pass.
 *
 * `eslint-scope` is the ESTree reference implementation used by ESLint. It does
 * not model `fn.length`, `for (let)` per-iteration freshness or arrow `this`
 * ownership, so those get separate checks below.
 *
 * Two compatibility notes, both verified by running it:
 * - `oxc-parser` nodes carry `start`/`end` but not `range`; `eslint-scope`
 *   dereferences `range`, so ranges are annotated before analysis.
 * - its reference list includes a write reference for each declaration
 *   identifier, so declarations are filtered out before comparing counts.
 */

interface Aggregate {
  bindings: Record<string, number>;
  references: Record<string, number>;
  unresolved: Record<string, number>;
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function toRecord(map: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...map.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

function annotateRanges(node: unknown): void {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) annotateRanges(child);
    return;
  }
  const record = node as { type?: unknown; start?: unknown; end?: unknown; range?: unknown };
  if (typeof record.type === 'string' && typeof record.start === 'number' && record.range === undefined) {
    record.range = [record.start, record.end];
  }
  for (const value of Object.values(node)) annotateRanges(value);
}

function oracleAggregate(code: string, sourceType: 'module' | 'script'): Aggregate {
  const parsed = parseSync(sourceType === 'module' ? 'oracle.mjs' : 'oracle.cjs', code, {
    sourceType,
    preserveParens: false,
  });
  annotateRanges(parsed.program);
  const manager = eslintScope.analyze(parsed.program as never, {
    ecmaVersion: 2022,
    sourceType,
  });

  const bindings = new Map<string, number>();
  const references = new Map<string, number>();
  const unresolved = new Map<string, number>();
  const declarations = new Set<unknown>();
  for (const scope of manager.scopes) {
    for (const variable of scope.variables) {
      if (variable.defs[0]?.type === 'ImplicitGlobalVariable') continue;
      bump(bindings, variable.name);
      for (const identifier of variable.identifiers) declarations.add(identifier);
    }
  }
  for (const scope of manager.scopes) {
    for (const reference of scope.references) {
      if (declarations.has(reference.identifier)) continue;
      bump(references, reference.identifier.name);
      if (reference.resolved === null) bump(unresolved, reference.identifier.name);
    }
  }
  return {
    bindings: toRecord(bindings),
    references: toRecord(references),
    unresolved: toRecord(unresolved),
  };
}

function oursAggregate(code: string, sourceType: 'module' | 'script'): {
  aggregate: Aggregate;
  graph: ScopeGraph;
} {
  const parsed = parseSync(sourceType === 'module' ? 'ours.mjs' : 'ours.cjs', code, {
    sourceType,
    preserveParens: false,
  });
  const graph = analyzeScopes(parsed.program, { sourceType });
  const bindings = new Map<string, number>();
  const references = new Map<string, number>();
  const unresolved = new Map<string, number>();
  for (const binding of graph.bindings) bump(bindings, binding.name);
  for (const reference of graph.references) {
    bump(references, reference.name);
    if (reference.bindingId === null) bump(unresolved, reference.name);
  }
  return {
    aggregate: {
      bindings: toRecord(bindings),
      references: toRecord(references),
      unresolved: toRecord(unresolved),
    },
    graph,
  };
}

const CORPUS: { name: string; code: string; sourceType?: 'module' | 'script' }[] = [
  {
    name: 'switch creates a block scope',
    code: 'function f(a) { let x = 1; switch (a) { case 1: let x = 2; return x; } return x; }',
  },
  {
    name: 'named function expression binds its name outside',
    code: 'const g = function f() { let f = 1; return f; };',
  },
  { name: 'destructured parameters', code: 'function f({ a }, b) { return a + b; }' },
  { name: 'block shadowing', code: 'let x = 1; { let x = 2; x; } x;' },
  { name: 'catch parameter scope', code: 'try { a(); } catch (e) { e; } e;' },
  { name: 'var hoisting out of blocks', code: 'function f() { { var x = 1; } return x; }' },
  { name: 'for-let capture', code: 'const a = []; for (let i = 0; i < 3; i++) { a.push(() => i); }' },
  { name: 'sloppy implicit global write', code: 'x = 1;', sourceType: 'script' },
  { name: 'arrow shares outer arguments', code: 'function f() { const g = () => arguments[0]; return g; }' },
  { name: 'class body and method scope', code: 'class A { m() { return A; } }' },
  { name: 'nested closures', code: 'function a() { let v = 1; return function b() { return v; }; }' },
  { name: 'default and rest parameters', code: 'function f(a, b = a, ...c) { return b + c.length; }' },
  { name: 'computed member key', code: 'const o = { a: 1 }; const m = o[a];' },
  { name: 'shorthand property is a reference', code: 'const a = 1; const o = { a };' },
  { name: 'labels are not bindings', code: 'outer: for (;;) { break outer; }' },
  { name: 'module import binding', code: 'import { x as y } from "m"; y;', sourceType: 'module' },
  { name: 'named class expression', code: 'const C = class D { m() { return D; } };' },
];

describe('@vmify/core scope analysis vs eslint-scope', () => {
  for (const fixture of CORPUS) {
    const sourceType = fixture.sourceType ?? 'script';
    it(`agrees on bindings and references: ${fixture.name}`, () => {
      const expected = oracleAggregate(fixture.code, sourceType);
      const actual = oursAggregate(fixture.code, sourceType).aggregate;
      expect(actual.bindings).toEqual(expected.bindings);
      expect(actual.references).toEqual(expected.references);
      expect(actual.unresolved).toEqual(expected.unresolved);
    });
  }
});

describe('@vmify/core fn.length matches native', () => {
  const FIXTURES = [
    'function f(a, b) {}',
    'function f(a, b = 1) {}',
    'function f(...a) {}',
    'function f({ a }, b) {}',
    'function f(a = 1, b) {}',
    'function f(a, { b }) {}',
    'function f(a, [b], c) {}',
    '({ m(a, b = 2) {} }).m',
    '(function (a, b) {})',
    '((a, ...b) => {})',
  ];

  for (const source of FIXTURES) {
    it(`computes fn.length for ${source}`, () => {
      const native = (0, eval)(`(${source})`) as (...args: unknown[]) => unknown;
      const graph = oursAggregate(`const __target = ${source};`, 'script').graph;
      const target = graph.functions.find((fn) => fn.paramCount !== 0) ?? graph.functions[0]!;
      expect(graph.functions.length).toBeGreaterThan(0);
      expect(target.paramCount).toBe(native.length);
    });
  }
});

describe('@vmify/core behavioural flags match native', () => {
  const mappedCases = [
    { code: 'function f(a) { arguments[0] = 1; return a; }', sourceType: 'script' as const },
    {
      code: 'function f(a) { "use strict"; arguments[0] = 1; return a; }',
      sourceType: 'script' as const,
    },
    { code: 'function f(a = 0) { arguments[0] = 1; return a; }', sourceType: 'script' as const },
    { code: 'function f(...a) { arguments[0] = 1; return a[0]; }', sourceType: 'script' as const },
  ];

  for (const fixture of mappedCases) {
    it(`agrees on mapped arguments: ${fixture.code}`, () => {
      const fn = (0, eval)(`(${fixture.code})`) as (value: number) => number;
      const nativeMapped = fn(0) === 1;
      const graph = oursAggregate(fixture.code, fixture.sourceType).graph;
      expect(graph.functions[0]!.isMappedArguments).toBe(nativeMapped);
    });
  }

  it('marks per-iteration bindings exactly when native shows freshness', () => {
    const captured =
      'const a = []; for (let i = 0; i < 3; i++) { a.push(() => i); } a.map((f) => f());';
    const nativeCaptured = (0, eval)(captured) as number[];
    expect(nativeCaptured).toEqual([0, 1, 2]);

    const withCapture = oursAggregate(captured, 'script').graph;
    expect(withCapture.bindings.find((binding) => binding.name === 'i')?.perIteration).toBe(true);

    const withoutCapture = 'let s = 0; for (let i = 0; i < 3; i++) { s += i; }';
    const noCapture = oursAggregate(withoutCapture, 'script').graph;
    expect(noCapture.bindings.find((binding) => binding.name === 'i')?.perIteration).toBe(false);
  });
});
