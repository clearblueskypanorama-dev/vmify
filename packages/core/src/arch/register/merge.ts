import { Op, definitionOf } from '../../isa/spec.js';
import { js } from '../../js-ast/builders.js';
import type { JsExpr, JsStmt, SymId } from '../../js-ast/nodes.js';
import { createSeededPrng } from '../../mutation/prng.js';
import { deriveSubSeed } from '../../mutation/seed.js';
import type { NativeArmEnvironment } from './arms.js';

/**
 * v2 merged handlers (`V2-5a`, `docs/IR.md` §4.29).
 *
 * Same-signature cold opcodes share one `case` block. The block reads the
 * physical opcode once and selects the expression, so operand decode and `pc`
 * advance stay shared while every case label remains unique.
 */

const MERGEABLE: ReadonlySet<number> = new Set([
  // W,R,R (4 words)
  Op.ADD_I32,
  Op.SUB_I32,
  Op.MUL_I32,
  Op.IMUL32,
  Op.BIT_AND,
  Op.BIT_OR,
  Op.BIT_XOR,
  Op.SHL,
  Op.SHR,
  Op.USHR,
  Op.LT,
  Op.LTE,
  Op.GT,
  Op.GTE,
  Op.SEQ,
  Op.ADD_ANY,
  Op.SUB_ANY,
  Op.MUL_ANY,
  Op.DIV_ANY,
  Op.MOD_ANY,
  Op.POW_ANY,
  Op.EQ,
  Op.NEQ,
  Op.SNEQ,
  Op.IN,
  // W,R (3 words)
  Op.MOV,
  Op.NEG,
  Op.POS,
  Op.NOT,
  Op.BIT_NOT,
  Op.CELL_NEW,
  // W,C (3 words)
  Op.CONST,
  Op.LOAD_GLOBAL,
  Op.TYPEOF_GLOBAL,
  // W (2 words)
  Op.LOAD_UNINIT,
  Op.GET_THIS,
  Op.OBJ_NEW,
]);

/** Deterministically groups same-signature cold ops into 2–3 label blocks. */
export function selectMergeGroups(
  opcodes: readonly number[],
  seed: number,
): number[][] {
  const bySignature = new Map<string, number[]>();
  for (const op of opcodes) {
    if (!MERGEABLE.has(op)) continue;
    const definition = definitionOf(op);
    if (definition === undefined) continue;
    const key = definition.operands.join(',');
    let list = bySignature.get(key);
    if (list === undefined) {
      list = [];
      bySignature.set(key, list);
    }
    list.push(op);
  }

  const groups: number[][] = [];
  for (const key of [...bySignature.keys()].sort()) {
    const list = bySignature.get(key)!;
    if (list.length < 2) continue;
    const ordered = [...list].sort((left, right) => left - right);
    const prng = createSeededPrng(deriveSubSeed(seed, `merge:${key}`));
    for (let index = ordered.length - 1; index > 0; index--) {
      const swap = prng.nextInt(index + 1);
      const value = ordered[index]!;
      ordered[index] = ordered[swap]!;
      ordered[swap] = value;
    }
    let index = 0;
    while (index + 3 <= ordered.length) {
      groups.push(ordered.slice(index, index + 3));
      index += 3;
    }
    while (index + 2 <= ordered.length) {
      groups.push(ordered.slice(index, index + 2));
      index += 2;
    }
  }
  return groups;
}

const { id, lit, bin, un, cond, call, prop, index, object, assign } = js;
const expr = js.exprStmt;
const decl = (
  sym: SymId,
  init: JsExpr | undefined,
  declKind: 'const' | 'let' = 'const',
): JsStmt => (declKind === 'let' ? js.letDecl(sym, init) : js.constDecl(sym, init));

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
