import { Op, definitionOf } from '../../isa/spec.js';
import type { JsExpr, JsStmt, SymId } from '../../js-ast/nodes.js';
import type { NativeArmEnvironment } from './arms.js';

/**
 * v2 merged handlers (`V2-5a`, `docs/IR.md` §4.29).
 *
 * Same-signature cold opcodes share one `case` block. The block reads the
 * physical opcode once and selects the expression, so operand decode and `pc`
 * advance stay shared while every case label remains unique.
 */

const id = (sym: SymId): JsExpr => ({ kind: 'id', sym });
const lit = (value: number): JsExpr => ({ kind: 'lit', value });
const bin = (op: string, left: JsExpr, right: JsExpr): JsExpr => ({
  kind: 'bin',
  op,
  left,
  right,
});
const un = (op: '!' | '~' | '+' | '-', arg: JsExpr): JsExpr => ({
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
const expr = (value: JsExpr): JsStmt => ({ kind: 'expr', expr: value });
const decl = (sym: SymId, init: JsExpr): JsStmt => ({
  kind: 'decl',
  declKind: 'const',
  bindings: [{ sym, init }],
});

function int32Expression(op: number, x: JsExpr, y: JsExpr, env: NativeArmEnvironment): JsExpr {
  switch (op) {
    case Op.ADD_I32:
      return env.int32('ADD_I32', x, y);
    case Op.SUB_I32:
      return env.int32('SUB_I32', x, y);
    case Op.BIT_XOR:
      return env.int32('BIT_XOR', x, y);
    case Op.MUL_I32:
      return bin('|', bin('*', x, y), lit(0));
    case Op.IMUL32:
      return call(prop({ kind: 'global', name: 'Math' }, 'imul'), [x, y]);
    case Op.BIT_AND:
      return bin('&', x, y);
    case Op.BIT_OR:
      return bin('|', x, y);
    case Op.SHL:
      return bin('<<', x, y);
    case Op.SHR:
      return bin('>>', x, y);
    case Op.USHR:
      return bin('>>>', x, y);
    case Op.LT:
      return bin('<', x, y);
    case Op.LTE:
      return bin('<=', x, y);
    case Op.GT:
      return bin('>', x, y);
    case Op.GTE:
      return bin('>=', x, y);
    case Op.SEQ:
      return bin('===', x, y);
    default:
      throw new RangeError(`unsupported merged Int32 opcode ${String(op)}`);
  }
}

function binaryExpression(
  op: number,
  x: JsExpr,
  y: JsExpr,
  env: NativeArmEnvironment,
): JsExpr | undefined {
  switch (op) {
    case Op.ADD_I32:
    case Op.SUB_I32:
    case Op.BIT_XOR:
    case Op.MUL_I32:
    case Op.IMUL32:
    case Op.BIT_AND:
    case Op.BIT_OR:
    case Op.SHL:
    case Op.SHR:
    case Op.USHR:
    case Op.LT:
    case Op.LTE:
    case Op.GT:
    case Op.GTE:
    case Op.SEQ:
      return int32Expression(op, x, y, env);
    case Op.ADD_ANY:
      return bin('+', x, y);
    case Op.SUB_ANY:
      return bin('-', x, y);
    case Op.MUL_ANY:
      return bin('*', x, y);
    case Op.DIV_ANY:
      return bin('/', x, y);
    case Op.MOD_ANY:
      return bin('%', x, y);
    case Op.POW_ANY:
      return bin('**', x, y);
    case Op.EQ:
      return bin('==', x, y);
    case Op.NEQ:
      return bin('!=', x, y);
    case Op.SNEQ:
      return bin('!==', x, y);
    case Op.IN:
      return call(prop({ kind: 'global', name: 'Reflect' }, 'has'), [y, x]);
    default:
      return undefined;
  }
}

function unaryExpression(op: number, x: JsExpr): JsExpr | undefined {
  switch (op) {
    case Op.MOV:
      return x;
    case Op.NEG:
      return un('-', x);
    case Op.POS:
      return un('+', x);
    case Op.NOT:
      return un('!', x);
    case Op.BIT_NOT:
      return un('~', x);
    case Op.CELL_NEW:
      return object([{ key: 'value', value: x }]);
    default:
      return undefined;
  }
}

function constExpression(
  op: number,
  at: SymId,
  env: NativeArmEnvironment,
): JsExpr | undefined {
  const value = env.readConst(id(at));
  switch (op) {
    case Op.CONST:
      return value;
    case Op.LOAD_GLOBAL:
      return call(env.helper('_lg'), [id(env.ctx), value]);
    case Op.TYPEOF_GLOBAL:
      return call(env.helper('_tg'), [id(env.ctx), value]);
    default:
      return undefined;
  }
}

function nullaryExpression(op: number, env: NativeArmEnvironment): JsExpr | undefined {
  switch (op) {
    case Op.LOAD_UNINIT:
      return env.helper('_T');
    case Op.GET_THIS:
      return id(env.tv);
    case Op.OBJ_NEW:
      return object([]);
    default:
      return undefined;
  }
}

function expressionOf(
  op: number,
  signature: string,
  env: NativeArmEnvironment,
  x?: JsExpr,
  y?: JsExpr,
  at?: SymId,
): JsExpr {
  if (signature === 'W,R,R') return binaryExpression(op, x!, y!, env)!;
  if (signature === 'W,R') return unaryExpression(op, x!)!;
  if (signature === 'W,C') return constExpression(op, at!, env)!;
  return nullaryExpression(op, env)!;
}

/** Builds one shared case body for a merged group. */
export function buildMergedArm(
  group: readonly number[],
  env: NativeArmEnvironment,
  labelOf: (opcode: number) => number,
): readonly JsStmt[] {
  const first = group[0]!;
  const definition = definitionOf(first);
  if (definition === undefined) {
    throw new RangeError(`unknown merged opcode ${String(first)}`);
  }
  const signature = definition.operands.join(',');
  const syms = new Map<number, JsExpr>();
  const p = env.fresh();
  const d = env.fresh();
  const stmts: JsStmt[] = [decl(p, index(id(env.c), id(env.pc)))];
  const register = (sym: SymId, init: JsExpr): void => {
    stmts.push(decl(sym, init));
  };
  register(d, index(id(env.c), bin('+', id(env.pc), lit(1))));

  if (signature === 'W,R,R') {
    const x = env.fresh();
    const y = env.fresh();
    register(x, index(id(env.s), index(id(env.c), bin('+', id(env.pc), lit(2)))));
    register(y, index(id(env.s), index(id(env.c), bin('+', id(env.pc), lit(3)))));
    for (const op of group) syms.set(op, expressionOf(op, signature, env, id(x), id(y)));
  } else if (signature === 'W,R') {
    const x = env.fresh();
    register(x, index(id(env.s), index(id(env.c), bin('+', id(env.pc), lit(2)))));
    for (const op of group) syms.set(op, expressionOf(op, signature, env, id(x)));
  } else if (signature === 'W,C') {
    const at = env.fresh();
    register(at, index(id(env.c), bin('+', id(env.pc), lit(2))));
    for (const op of group) syms.set(op, expressionOf(op, signature, env, undefined, undefined, at));
  } else if (signature === 'W') {
    for (const op of group) syms.set(op, expressionOf(op, signature, env));
  } else {
    throw new RangeError(`unsupported merged signature ${signature}`);
  }

  const last = group[group.length - 1]!;
  if (syms.get(last) === undefined) {
    throw new RangeError(`unsupported merged opcode ${String(last)} (${signature})`);
  }
  let value = syms.get(last)!;
  for (let i = group.length - 2; i >= 0; i--) {
    const op = group[i]!;
    value = cond(bin('===', id(p), lit(labelOf(op))), syms.get(op)!, value);
  }
  stmts.push(expr(assign(index(id(env.s), id(d)), value)));
  const words = signature === 'W,R,R' ? 4 : signature === 'W' ? 2 : 3;
  stmts.push(expr(assign(id(env.pc), bin('+', id(env.pc), lit(words)))));
  return stmts;
}
