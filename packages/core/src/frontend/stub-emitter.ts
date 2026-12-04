import { createSymbolArena, type SymbolArena } from '../js-ast/hygiene.js';
import type { JsExpr, JsStmt, SymId } from '../js-ast/nodes.js';
import { printExpression, printStatements } from '../js-ast/printer.js';
import { pickFreshIdentifier, STUB_LOCAL_RESERVED } from './selector.js';

/**
 * Selective-mode host stubs (`V2-7c-3`). The stub is emitted through the
 * hygienic JsAst and spliced into the original source, so captured outer
 * bindings and the runtime entry never collide with stub-local names.
 */

export interface StubOuterBinding {
  readonly name: string;
  readonly assignable: boolean;
}

export interface StubTarget {
  readonly kind: 'declaration' | 'expression' | 'arrow';
  readonly name: string;
  readonly paramCount: number;
  readonly capturedOuter: readonly StubOuterBinding[];
}

const STUB_REST_NAME = STUB_LOCAL_RESERVED[0];
const STUB_SETTER_VALUE = STUB_LOCAL_RESERVED[1];

const id = (sym: SymId): JsExpr => ({ kind: 'id', sym });
const global = (name: string): JsExpr => ({ kind: 'global', name });
const lit = (value: string | number | boolean | null): JsExpr => ({ kind: 'lit', value });
const prop = (obj: JsExpr, name: string): JsExpr => ({ kind: 'raw_prop', obj, prop: name });
const object = (props: readonly { key: string; value: JsExpr }[]): JsExpr => ({
  kind: 'object',
  props,
});
const call = (callee: JsExpr, args: readonly JsExpr[]): JsExpr => ({
  kind: 'call',
  callee,
  args,
});
const assign = (target: JsExpr, value: JsExpr): JsStmt => ({
  kind: 'expr',
  expr: { kind: 'assign', op: '=', target, value },
});
const expr = (value: JsExpr): JsStmt => ({ kind: 'expr', expr: value });
const ret = (arg: JsExpr): JsStmt => ({ kind: 'return', arg });
const fn = (
  params: readonly SymId[],
  body: readonly JsStmt[],
  isArrow = false,
  rest?: SymId,
  name?: string,
): JsExpr => ({
  kind: 'fn',
  params,
  body,
  ...(isArrow ? { isArrow: true } : {}),
  ...(rest === undefined ? {} : { rest }),
  ...(name === undefined ? {} : { name }),
});

function buildParams(
  target: StubTarget,
  preserveMetadata: boolean,
  taken: Set<string>,
  arena: SymbolArena,
): SymId[] {
  if (!preserveMetadata) return [];
  const reserved = new Set<string>([...taken, ...STUB_LOCAL_RESERVED]);
  const params: SymId[] = [];
  for (let index = 0; index < target.paramCount; index++) {
    const name = pickFreshIdentifier(`_${String(index)}`, reserved);
    reserved.add(name);
    taken.add(name);
    params.push(arena.reserve(name));
  }
  return params;
}

/**
 * Live `env` bridge. Accessors are arrows because a method getter would bind
 * its own empty `arguments`, breaking an outer `arguments` capture.
 */
function buildEnv(
  target: StubTarget,
  taken: Set<string>,
  arena: SymbolArena,
): JsExpr | undefined {
  if (target.capturedOuter.length === 0) return undefined;
  const valueName = pickFreshIdentifier(STUB_SETTER_VALUE, taken);
  taken.add(valueName);
  const value = arena.reserve(valueName);
  const entries = target.capturedOuter.map(({ name, assignable }) => ({
    key: name,
    value: object([
      { key: 'get', value: fn([], [ret(global(name))], true) },
      ...(assignable
        ? [{ key: 'set', value: fn([value], [assign(global(name), id(value))], true) }]
        : []),
      { key: 'enumerable', value: lit(true) },
      { key: 'configurable', value: lit(false) },
    ]),
  }));
  return call(prop(global('Object'), 'defineProperties'), [
    call(prop(global('Object'), 'create'), [lit(null)]),
    object(entries),
  ]);
}

export function buildStub(
  target: StubTarget,
  entryFnId: number,
  runtimeFnName: string,
  preserveMetadata: boolean,
): string {
  const arena = createSymbolArena(0);
  const taken = new Set<string>([
    runtimeFnName,
    ...target.capturedOuter.map((binding) => binding.name),
  ]);
  const params = buildParams(target, preserveMetadata, taken, arena);
  const restName =
    target.kind === 'arrow'
      ? pickFreshIdentifier(STUB_REST_NAME, new Set<string>([...taken, STUB_SETTER_VALUE]))
      : undefined;
  if (restName !== undefined) taken.add(restName);
  const rest = restName === undefined ? undefined : arena.reserve(restName);
  const env = buildEnv(target, taken, arena);
  const args: JsExpr = rest === undefined ? global('arguments') : id(rest);
  const callExpr = call(global(runtimeFnName), [
    lit(entryFnId),
    args,
    global('this'),
    ...(env === undefined ? [] : [env]),
  ]);

  if (target.kind === 'declaration') {
    const stmt: JsStmt = {
      kind: 'fn_decl',
      name: target.name,
      params,
      ...(rest === undefined ? {} : { rest }),
      body: [ret(callExpr)],
    };
    return printStatements([stmt], arena, 0);
  }
  if (target.kind === 'expression') {
    return printExpression(
      fn(params, [ret(callExpr)], false, rest, preserveMetadata && target.name ? target.name : undefined),
      arena,
    );
  }
  const arrow = fn([], [ret(callExpr)], true, rest);
  if (preserveMetadata && target.paramCount > 0) {
    return printExpression(
      call(prop(global('Object'), 'defineProperty'), [
        arrow,
        lit('length'),
        object([
          { key: 'value', value: lit(target.paramCount) },
          { key: 'configurable', value: lit(true) },
        ]),
      ]),
      arena,
    );
  }
  return `(${printExpression(arrow, arena)})`;
}
