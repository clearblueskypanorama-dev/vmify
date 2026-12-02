import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { analyzeScopes, type ScopeGraph } from '../src/ir/scope.js';

function analyze(code: string, sourceType: 'module' | 'script' = 'module'): ScopeGraph {
  const parsed = parseSync(sourceType === 'module' ? 'input.mjs' : 'input.cjs', code, {
    sourceType,
    preserveParens: false,
  });
  if (parsed.errors.length > 0) {
    throw new Error(`fixture does not parse: ${parsed.errors[0]?.message ?? 'unknown'}`);
  }
  return analyzeScopes(parsed.program, { sourceType });
}

function bindingsNamed(graph: ScopeGraph, name: string): { id: number; kind: string }[] {
  return graph.bindings
    .filter((binding) => binding.name === name)
    .map((binding) => ({ id: binding.id, kind: binding.kind }));
}

function resolveOf(graph: ScopeGraph, name: string, occurrence = 0): number | null {
  const matches = graph.references.filter((reference) => reference.name === name);
  const reference = matches[occurrence];
  if (reference === undefined) throw new Error(`no reference named ${name}#${occurrence}`);
  return reference.bindingId;
}

function functionByFlag(graph: ScopeGraph, predicate: (fn: ScopeGraph['functions'][number]) => boolean) {
  const found = graph.functions.filter(predicate);
  return found;
}

describe('@vmify/core scope analysis', () => {
  it('creates a distinct binding for shadowed block declarations', () => {
    const graph = analyze('let x = 1; { let x = 2; x; } x;');
    const xs = bindingsNamed(graph, 'x');
    expect(xs).toHaveLength(2);
    const refs = graph.references.filter((reference) => reference.name === 'x');
    expect(refs).toHaveLength(2);
    expect(refs[0]!.bindingId).toBe(xs[1]!.id);
    expect(refs[1]!.bindingId).toBe(xs[0]!.id);
  });

  it('hoists var out of nested blocks into the function scope', () => {
    const graph = analyze('function f() { { var x = 1; } return x; }');
    const x = graph.bindings.find((binding) => binding.name === 'x');
    expect(x?.kind).toBe('var');
    const xScope = graph.scopes[x!.scopeId]!;
    expect(xScope.kind).toBe('function');
    expect(resolveOf(graph, 'x')).toBe(x!.id);
  });

  it('resolves catch parameters only inside the catch scope', () => {
    const graph = analyze('try {} catch (e) { e; } e;');
    const e = graph.bindings.find((binding) => binding.name === 'e');
    expect(e?.kind).toBe('catch');
    expect(resolveOf(graph, 'e', 0)).toBe(e!.id);
    expect(resolveOf(graph, 'e', 1)).toBeNull();
  });

  it('attributes this to the nearest non-arrow function', () => {
    const graph = analyze('function f() { const g = () => this.x; return g; }');
    expect(functionByFlag(graph, (fn) => fn.isArrow)).toHaveLength(1);
    const plain = graph.functions.filter((fn) => !fn.isArrow);
    expect(plain).toHaveLength(1);
    expect(plain[0]!.usesThis).toBe(true);
    expect(graph.functions.find((fn) => fn.isArrow)?.usesThis).toBe(false);
  });

  it('binds arguments to the enclosing non-arrow function only', () => {
    const graph = analyze('function f() { return arguments[0]; }');
    expect(graph.functions[0]!.usesArguments).toBe(true);

    const arrowOnly = analyze('const g = () => arguments;');
    expect(arrowOnly.references.every((reference) => reference.bindingId === null)).toBe(true);
    expect(arrowOnly.functions[0]!.usesArguments).toBe(false);
  });

  it('marks mapped arguments only for sloppy functions with simple parameters', () => {
    const sloppy = analyze('function f(a) { arguments[0] = 1; }', 'script');
    expect(sloppy.functions[0]!.isMappedArguments).toBe(true);

    const withDefault = analyze('function f(a = 1) { arguments[0] = 1; }', 'script');
    expect(withDefault.functions[0]!.isMappedArguments).toBe(false);

    const withRest = analyze('function f(...a) { arguments[0] = 1; }', 'script');
    expect(withRest.functions[0]!.isMappedArguments).toBe(false);

    const strictFn = analyze('function f(a) { "use strict"; arguments[0] = 1; }', 'script');
    expect(strictFn.functions[0]!.isMappedArguments).toBe(false);
  });

  it('inherits strict mode from the module and from directives', () => {
    expect(analyze('function f() {}').functions[0]!.strict).toBe(true);

    const scriptLoose = analyze('function f() {}', 'script');
    expect(scriptLoose.strict).toBe(false);
    expect(scriptLoose.functions[0]!.strict).toBe(false);

    const scriptStrict = analyze('"use strict"; function f() {}', 'script');
    expect(scriptStrict.strict).toBe(true);
    expect(scriptStrict.functions[0]!.strict).toBe(true);
  });

  it('flags per-iteration bindings only when a nested function captures them', () => {
    const captured = analyze('const a = []; for (let i = 0; i < 3; i++) { a.push(() => i); }');
    const capturedI = captured.bindings.find((binding) => binding.name === 'i');
    expect(capturedI?.perIteration).toBe(true);

    const notCaptured = analyze('let sum = 0; for (let i = 0; i < 3; i++) { sum += i; }');
    const plainI = notCaptured.bindings.find((binding) => binding.name === 'i');
    expect(plainI?.perIteration).toBe(false);
  });

  it('leaves unresolved identifiers without a binding', () => {
    const graph = analyze('foo();');
    expect(resolveOf(graph, 'foo')).toBeNull();
  });

  it('counts fn.length parameters separately from total parameters', () => {
    const graph = analyze('function f(a, b = 1, ...c) {}');
    expect(graph.functions[0]!.paramCount).toBe(1);
    expect(graph.functions[0]!.totalParams).toBe(3);
  });

  it('marks new.target on the owning function', () => {
    const graph = analyze('function f() { return new.target; }');
    expect(graph.functions[0]!.usesNewTarget).toBe(true);
  });

  it('declares destructured binding names and treats shorthand properties as references', () => {
    const graph = analyze('const { a, b: [c] } = obj; const o = { a };');
    expect(bindingsNamed(graph, 'a')).toHaveLength(1);
    expect(bindingsNamed(graph, 'c')).toHaveLength(1);
    expect(graph.references.filter((reference) => reference.name === 'a')).toHaveLength(1);
  });

  it('ignores non-computed member property names', () => {
    const graph = analyze('obj.foo; obj[bar];');
    expect(graph.references.filter((reference) => reference.name === 'foo')).toHaveLength(0);
    expect(graph.references.filter((reference) => reference.name === 'bar')).toHaveLength(1);
  });

  it('resolves class names through the inner class binding', () => {
    const graph = analyze('class A { m() { return A; } }');
    const a = graph.bindings.filter((binding) => binding.name === 'A');
    expect(a).toHaveLength(2);
    const outer = a.find((binding) => graph.scopes[binding.scopeId]!.kind === 'global')!;
    const inner = a.find((binding) => graph.scopes[binding.scopeId]!.kind === 'class')!;
    expect(outer.id).not.toBe(inner.id);
    expect(resolveOf(graph, 'A')).toBe(inner.id);
  });

  it('gives switch case bodies their own block scope', () => {
    const graph = analyze(
      'function f(a) { let x = 1; switch (a) { case 1: let x = 2; return x; } return x; }',
    );
    expect(graph.bindings.filter((binding) => binding.name === 'x')).toHaveLength(2);
  });

  it('binds a named function expression name outside the function scope', () => {
    const graph = analyze('const g = function f() { let f = 1; return f; }');
    const fs = graph.bindings.filter((binding) => binding.name === 'f');
    expect(fs).toHaveLength(2);
    expect(fs.map((binding) => binding.kind).sort()).toEqual(['function', 'let']);
    expect(resolveOf(graph, 'f')).toBe(fs.find((binding) => binding.kind === 'let')!.id);
  });

  it('counts destructuring parameters in fn.length', () => {
    const graph = analyze('function f({ a }, b) {}');
    expect(graph.functions[0]!.paramCount).toBe(2);
    expect(graph.functions[0]!.isMappedArguments).toBe(false);
  });
});
