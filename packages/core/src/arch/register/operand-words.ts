import type {
  JsExpr,
  JsStmt,
  JsSwitchCase,
  SymId,
} from '../../js-ast/nodes.js';

/**
 * Rewrites the operand fetch offsets of one handler body (`V2-8b-1`).
 *
 * Operand words move inside the instruction, so every `code[pc + k]` read has
 * to use the physical slot instead of the logical one. The only such reads are
 * `index(code, pc + <literal>)`, which makes this a single choke point that
 * covers all emitters (including merged and superop arms) without duplicating
 * per-site offsets. The tree is copied, never mutated: arm builders reuse
 * expression nodes across opcodes with different permutations.
 */
export function applyOperandOffsets(
  body: readonly JsStmt[],
  code: SymId,
  pc: SymId,
  offsetOf: (word: number) => number,
): readonly JsStmt[] {
  return stmts(body);

  function stmts(list: readonly JsStmt[]): readonly JsStmt[] {
    return list.map(stmt);
  }

  function expr(node: JsExpr): JsExpr {
    if (node.kind === 'index' && isId(node.obj, code)) {
      const word = literalOffset(node.index, pc);
      if (word !== undefined) {
        return { kind: 'index', obj: node.obj, index: offsetExpr(node.index, word, offsetOf) };
      }
    }
    return mapExpr(node);
  }

  function mapExpr(node: JsExpr): JsExpr {
    switch (node.kind) {
      case 'id':
      case 'global':
      case 'lit':
      case 'regexp':
        return node;
      case 'raw_prop':
        return { kind: 'raw_prop', obj: expr(node.obj), prop: node.prop };
      case 'index':
        return { kind: 'index', obj: expr(node.obj), index: expr(node.index) };
      case 'array':
        return { kind: 'array', elements: node.elements.map(expr) };
      case 'object':
        return {
          kind: 'object',
          props: node.props.map((entry) => ({ key: entry.key, value: expr(entry.value) })),
        };
      case 'unary':
        return { kind: 'unary', op: node.op, arg: expr(node.arg) };
      case 'bin':
        return { kind: 'bin', op: node.op, left: expr(node.left), right: expr(node.right) };
      case 'cond':
        return { kind: 'cond', test: expr(node.test), cons: expr(node.cons), alt: expr(node.alt) };
      case 'assign':
        return { kind: 'assign', op: node.op, target: expr(node.target), value: expr(node.value) };
      case 'call':
        return { kind: 'call', callee: expr(node.callee), args: node.args.map(expr) };
      case 'new':
        return { kind: 'new', callee: expr(node.callee), args: node.args.map(expr) };
      case 'fn':
        return {
          kind: 'fn',
          params: node.params,
          ...(node.rest === undefined ? {} : { rest: node.rest }),
          ...(node.name === undefined ? {} : { name: node.name }),
          body: stmts(node.body),
          ...(node.isArrow === undefined ? {} : { isArrow: node.isArrow }),
          ...(node.isGenerator === undefined ? {} : { isGenerator: node.isGenerator }),
        };
      case 'seq':
        return { kind: 'seq', exprs: node.exprs.map(expr) };
    }
  }

  function stmt(node: JsStmt): JsStmt {
    switch (node.kind) {
      case 'decl':
        return {
          kind: 'decl',
          declKind: node.declKind,
          bindings: node.bindings.map((binding) => ({
            sym: binding.sym,
            ...(binding.init === undefined ? {} : { init: expr(binding.init) }),
          })),
        };
      case 'fn_decl':
        return {
          kind: 'fn_decl',
          name: node.name,
          params: node.params,
          ...(node.rest === undefined ? {} : { rest: node.rest }),
          body: stmts(node.body),
        };
      case 'expr':
        return { kind: 'expr', expr: expr(node.expr) };
      case 'block':
        return { kind: 'block', stmts: stmts(node.stmts) };
      case 'if':
        return {
          kind: 'if',
          test: expr(node.test),
          cons: stmts(node.cons),
          ...(node.alt === undefined ? {} : { alt: stmts(node.alt) }),
        };
      case 'for_inf':
        return { kind: 'for_inf', body: stmts(node.body) };
      case 'for_range':
        return {
          kind: 'for_range',
          iterSym: node.iterSym,
          init: expr(node.init),
          test: expr(node.test),
          step: expr(node.step),
          body: stmts(node.body),
        };
      case 'while':
        return { kind: 'while', test: expr(node.test), body: stmts(node.body) };
      case 'switch':
        return {
          kind: 'switch',
          disc: expr(node.disc),
          cases: node.cases.map(
            (entry): JsSwitchCase => ({
              tests: entry.tests.map(expr),
              body: stmts(entry.body),
            }),
          ),
          ...(node.defaultBody === undefined ? {} : { defaultBody: stmts(node.defaultBody) }),
        };
      case 'try':
        return {
          kind: 'try',
          block: stmts(node.block),
          ...(node.catchParam === undefined ? {} : { catchParam: node.catchParam }),
          ...(node.catchBlock === undefined ? {} : { catchBlock: stmts(node.catchBlock) }),
          ...(node.finalizer === undefined ? {} : { finalizer: stmts(node.finalizer) }),
        };
      case 'return':
        return { kind: 'return', ...(node.arg === undefined ? {} : { arg: expr(node.arg) }) };
      case 'throw':
        return { kind: 'throw', arg: expr(node.arg) };
      case 'break':
      case 'continue':
      case 'debugger':
      case 'empty':
        return node;
    }
  }
}

function isId(node: JsExpr, sym: SymId): boolean {
  return node.kind === 'id' && node.sym === sym;
}

/** Matches `pc + <positive literal>` and returns the literal. */
function literalOffset(node: JsExpr, pc: SymId): number | undefined {
  if (node.kind !== 'bin' || node.op !== '+') return undefined;
  if (!isId(node.left, pc)) return undefined;
  if (node.right.kind !== 'lit') return undefined;
  const value = node.right.value;
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined;
}

function offsetExpr(
  node: JsExpr,
  word: number,
  offsetOf: (word: number) => number,
): JsExpr {
  if (node.kind !== 'bin' || node.right.kind !== 'lit') {
    throw new RangeError('unreachable: operand offset is not `pc + literal`');
  }
  return { kind: 'bin', op: '+', left: node.left, right: { kind: 'lit', value: offsetOf(word) } };
}
