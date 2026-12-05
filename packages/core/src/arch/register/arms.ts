import type { DynamicSuperopArg, DynamicSuperopSpec } from '../../isa/dynamic-superops.js';
import { Op } from '../../isa/spec.js';
import { js } from '../../js-ast/builders.js';
import type { JsExpr, JsStmt, SymId } from '../../js-ast/nodes.js';
import type { NodePoolSymbols } from '../../pipeline/types.js';
import type { ProgramFeatures } from '../../runtime/analysis.js';

/**
 * Native register handler table (`V2-4a`, `docs/IR.md` §4.23).
 *
 * Every arm is built directly in the hygienic JsAst. The parser bridge that
 * mirrored `runtime/emit/cases.ts` is gone, so constant reads and Int32 math
 * flow through the shared interceptors instead of a string template.
 */

export interface NativeArmEnvironment {
  readonly f: SymId;
  readonly c: SymId;
  readonly k: SymId;
  readonly s: SymId;
  readonly tv: SymId;
  readonly pc: SymId;
  /** Decoded opcode for the current instruction (`V2-8c` rolling fetch). */
  readonly op?: JsExpr;
  readonly fs: SymId;
  readonly ctx: SymId;
  readonly ex: SymId;
  readonly enter: SymId;
  readonly features: ProgramFeatures;
  readonly fresh: () => SymId;
  /** Resolves a runtime helper name and records that it is used. */
  readonly helper: (name: string) => JsExpr;
  readonly readConst: (indexExpr: JsExpr) => JsExpr;
  readonly int32: (
    op: 'ADD_I32' | 'SUB_I32' | 'BIT_XOR',
    lhs: JsExpr,
    rhs: JsExpr,
  ) => JsExpr;
  /** Exact 32-bit multiply; `_im` under the zero-intrinsic core, else `Math.imul`. */
  readonly imul32: (lhs: JsExpr, rhs: JsExpr) => JsExpr;
  /** Tier 2 slot read interceptor (`V2-8e`); absent keeps raw access. */
  readonly readSlot?: (index: JsExpr) => JsExpr;
  /** Tier 2 slot write interceptor (`V2-8e`); absent keeps raw access. */
  readonly writeSlot?: (index: JsExpr, value: JsExpr) => JsStmt;
  /** Restores a Tier 1/2 lease before a raw slot-window operation (`V2-8e`). */
  readonly leaseBarrier?: () => readonly JsStmt[];
  /** Core-owned release function for one frame; absent when no hook needs it. */
  readonly release?: SymId;
  /** Per-call LUT active (`V2-5c`); arms release it before popping a frame. */
  readonly perCall?: boolean;
  /** Sealed node-pool readers (`V2-8f`); absent keeps the plain node table. */
  readonly nodePool?: NodePoolSymbols;
  /** Post-await mesh handoff (`V2-5c`). */
  readonly hops?: {
    readonly budget: number;
    readonly seed: number;
    readonly allowPrelude: boolean;
  };
  /** Fiber slice state (`V2-5c`); `left` lives in the dispatcher. */
  readonly fiber?: {
    readonly budget: number;
    readonly left: SymId;
  };
  /**
   * Engine-sliced dispatcher (`V2-8b-3b`). Fiber handoff returns to `_dr`
   * instead of running `_fs` inside the arm.
   */
  readonly splitDispatch?: boolean;
  readonly nodeBeforeSwitch?: (fromNode: JsExpr, toNode: JsExpr) => readonly JsStmt[];
  readonly nodeAfterSwitch?: (fromNode: JsExpr, toNode: JsExpr) => readonly JsStmt[];
}

const {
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
  newExpr,
  ifStmt,
  whileStmt,
  forRange,
  ret,
  throwStmt,
} = js;
/** Raw codec helpers live under `_$` so arena names cannot collide. */
const rawGlobal = (name: string): JsExpr => js.global(`_$${name.slice(1)}`);
const expr = js.exprStmt;
const decl = (
  sym: SymId,
  init: JsExpr | undefined,
  declKind: 'const' | 'let' = 'const',
): JsStmt => (declKind === 'let' ? js.letDecl(sym, init) : js.constDecl(sym, init));
const breakStmt: JsStmt = js.breakStmt();
/**
 * Arm-level restart. In the sliced dispatcher (`V2-8b-3b`) the arm runs inside
 * `_d<engine>`'s loop, so a restart is a `continue`; the loop head then checks
 * whether the frame moved to another engine.
 */
const armBreak = (env: NativeArmEnvironment): JsStmt =>
  env.splitDispatch === true ? js.continueStmt() : breakStmt;
const increment = js.inc;

/** Reads a slot through the optional `V2-8e` interceptor. */
export const readSlot = (env: NativeArmEnvironment, at: JsExpr): JsExpr =>
  env.readSlot === undefined ? index(id(env.s), at) : env.readSlot(at);

/** Writes a slot through the optional `V2-8e` interceptor. */
export const writeSlot = (
  env: NativeArmEnvironment,
  at: JsExpr,
  value: JsExpr,
): JsStmt =>
  env.writeSlot === undefined
    ? expr(assign(index(id(env.s), at), value))
    : env.writeSlot(at, value);

class ArmBuilder {
  private readonly stmts: JsStmt[] = [];
  readonly slot = (at: JsExpr): JsExpr => index(id(this.env.s), at);
  readonly code = (at: JsExpr): JsExpr => index(id(this.env.c), at);
  readonly slotAt = (word: number): JsExpr => this.slot(this.code(bin('+', id(this.env.pc), lit(word))));
  readonly local = (): SymId => this.env.fresh();
  readonly temp = (): SymId => this.env.fresh();

  constructor(readonly env: NativeArmEnvironment) {}

  push(...items: readonly JsStmt[]): this {
    this.stmts.push(...items);
    return this;
  }

  declare(sym: SymId, init: JsExpr, kind: 'const' | 'let' = 'const'): this {
    this.stmts.push(decl(sym, init, kind));
    return this;
  }

  assign(target: JsExpr, value: JsExpr): this {
    this.stmts.push(expr(assign(target, value)));
    return this;
  }

  advance(words: number): this {
    this.stmts.push(expr(assign(id(this.env.pc), bin('+', id(this.env.pc), lit(words)))));
    return this;
  }

  jump(value: JsExpr): this {
    this.stmts.push(expr(assign(id(this.env.pc), value)));
    return this;
  }

  call(name: string, args: readonly JsExpr[]): JsExpr {
    return call(name === 'enter' ? id(this.env.enter) : this.env.helper(name), args);
  }

  helper(name: string): JsExpr {
    return this.env.helper(name);
  }

  constAt(word: number): JsExpr {
    return this.env.readConst(this.code(bin('+', id(this.env.pc), lit(word))));
  }

  build(): readonly JsStmt[] {
    return this.stmts;
  }
}

function emitArithmetic(add: (opcode: number, body: readonly JsStmt[]) => void, env: NativeArmEnvironment): void {
  const operand = (word: number): JsExpr =>
    index(id(env.c), bin('+', id(env.pc), lit(word)));
  const target = operand(1);
  const left = readSlot(env, operand(2));
  const right = readSlot(env, operand(3));
  const assignTarget = (value: JsExpr): readonly JsStmt[] => [
    writeSlot(env, target, value),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(4)))),
  ];
  const simple = (op: string): readonly JsStmt[] => assignTarget(bin(op, left, right));

  add(Op.CONST, [
    writeSlot(env, target, env.readConst(operand(2))),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(3)))),
  ]);
  add(Op.MOV, [
    writeSlot(env, target, readSlot(env, operand(2))),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(3)))),
  ]);
  add(Op.ADD_I32, assignTarget(env.int32('ADD_I32', left, right)));
  add(Op.SUB_I32, assignTarget(env.int32('SUB_I32', left, right)));
  add(Op.MUL_I32, assignTarget(bin('|', bin('*', left, right), lit(0))));
  add(Op.IMUL32, assignTarget(env.imul32(left, right)));
  add(Op.BIT_AND, simple('&'));
  add(Op.BIT_OR, simple('|'));
  add(Op.BIT_XOR, assignTarget(env.int32('BIT_XOR', left, right)));
  add(Op.SHL, simple('<<'));
  add(Op.SHR, simple('>>'));
  add(Op.USHR, simple('>>>'));
  add(Op.LT, simple('<'));
  add(Op.LTE, simple('<='));
  add(Op.GT, simple('>'));
  add(Op.GTE, simple('>='));
  add(Op.SEQ, simple('==='));
}

function emitControlFlow(add: (opcode: number, body: readonly JsStmt[]) => void, env: NativeArmEnvironment): void {
  const b = new ArmBuilder(env);
  add(Op.JMP, [
    expr(assign(id(env.pc), index(id(env.c), bin('+', id(env.pc), lit(1))))),
  ]);
  add(Op.JMP_IF_FALSE, [
    expr(assign(
      id(env.pc),
      cond(
        readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(1)))),
        bin('+', id(env.pc), lit(3)),
        index(id(env.c), bin('+', id(env.pc), lit(2))),
      ),
    )),
  ]);
  const hopStatements = (
    target: JsExpr,
    previous: JsExpr,
    targetPc: JsExpr,
  ): readonly JsStmt[] => {
    if (env.hops === undefined) return [];
    const frame = id(env.f);
    const cap = prop(id(env.ex), 'cap');
    const awaitGate = env.hops.allowPrelude ? lit(true) : prop(frame, 'aw');
    const targetUnvisited = bin(
      '===',
      bin('&', bin('>>>', prop(frame, 'vn'), target), lit(1)),
      lit(0),
    );
    const condition = bin(
      '&&',
      bin('!==', cap, lit(null)),
      bin(
        '&&',
        prop(prop(frame, 'fn'), 'a'),
        bin(
          '&&',
          awaitGate,
          bin(
            '&&',
            bin('<', prop(frame, 'hc'), lit(env.hops.budget)),
            bin(
              '&&',
              bin('!==', target, previous),
              bin('&&', bin('<', target, lit(32)), targetUnvisited),
            ),
          ),
        ),
      ),
    );
    const mark = ifStmt(bin('<', target, lit(32)), [
      expr(assign(
        prop(frame, 'vn'),
        bin(
          '>>>',
          bin('|', prop(frame, 'vn'), bin('<<', lit(1), target)),
          lit(0),
        ),
      )),
    ]);
    const incrementHop = expr(assign(
      prop(frame, 'hc'),
      bin('+', prop(frame, 'hc'), lit(1)),
    ));
    const mechanism = bin(
      '&',
      bin('+', prop(frame, 'hc'), lit(env.hops.seed)),
      lit(1),
    );
    return [
      ifStmt(condition, [
        mark,
        expr(assign(prop(frame, 'pc'), targetPc)),
        incrementHop,
        ret(object([
          { key: 'k', value: lit(2) },
          {
            key: 'r',
            value: object([
              { key: 'fs', value: id(env.fs) },
              { key: 'f', value: frame },
              { key: 'hk', value: lit(1) },
              { key: 'mc', value: mechanism },
              { key: 'cap', value: cap },
            ]),
          },
        ])),
      ]),
    ];
  };
  const fiberSlice = (node: JsExpr, targetPc: JsExpr): readonly JsStmt[] => {
    if (env.fiber === undefined) return [];
    const frame = id(env.f);
    const action: JsStmt[] =
      env.splitDispatch === true
        ? [ret(lit(2))]
        : [expr(assign(
            id(env.fiber.left),
            call(env.helper('_fs'), [
              id(env.ex),
              bin('-', lit(env.fiber.budget), id(env.fiber.left)),
            ]),
          ))];
    const due = bin(
      '&&',
      un('!', prop(prop(frame, 'fn'), 'a')),
      bin('<=', id(env.fiber.left), lit(0)),
    );
    if (!env.features.hasHandlers) {
      return [ifStmt(due, action)];
    }
    const bid = env.fresh();
    return [
      ifStmt(due, [
        decl(bid, call(env.helper('_bi'), [prop(frame, 'fn'), node, targetPc])),
        ifStmt(
          bin(
            '||',
            bin('===', id(bid), un('void', lit(0))),
            bin(
              '===',
              call(env.helper('_ha'), [prop(frame, 'fn'), node, id(bid)]),
              un('void', lit(0)),
            ),
          ),
          action,
        ),
      ]),
    ];
  };
  if (env.features.hasMesh) {
    const mesh = new ArmBuilder(env);
    const target = mesh.local();
    const targetPc = mesh.local();
    const node = mesh.local();
    const previous = mesh.local();
    const functionExpr = prop(id(env.f), 'fn');
    const nodeAt = (indexExpr: JsExpr): JsExpr =>
      index(prop(functionExpr, 'n'), indexExpr);
    mesh.declare(target, index(id(env.c), bin('+', id(env.pc), lit(1))));
    mesh.declare(targetPc, index(id(env.c), bin('+', id(env.pc), lit(2))));
    mesh.declare(node, nodeAt(id(target)));
    mesh.declare(previous, prop(id(env.f), 'nd'));
    mesh.push(...(env.nodeBeforeSwitch?.(id(previous), id(target)) ?? []));
    if (env.features.needsSlotRemap) {
      mesh.assign(
        id(env.s),
        mesh.call('_mv', [
          id(env.s),
          prop(nodeAt(id(previous)), 'y'),
          prop(id(node), 'y'),
          prop(functionExpr, 's'),
        ]),
      );
      mesh.assign(prop(id(env.f), 'sl'), id(env.s));
    }
    const nodePool = env.nodePool;
    const nextCode = nodePool === undefined ? undefined : mesh.local();
    if (nodePool !== undefined && nextCode !== undefined) {
      mesh.declare(
        nextCode,
        cond(
          bin('!==', id(target), id(previous)),
          call(id(nodePool.na), [prop(id(env.f), 'fid'), id(target)]),
          id(env.c),
        ),
      );
    }
    mesh.assign(prop(id(env.f), 'nd'), id(target));
    if (env.features.hasRolling) {
      mesh.assign(prop(id(env.f), 'r'), bin('|', prop(id(node), 'r'), lit(0)));
    }
    if (env.features.hasEngines) {
      mesh.assign(prop(id(env.f), 'en'), bin('|', prop(id(node), 'e'), lit(0)));
    }
    mesh.assign(
      prop(id(env.f), 'c'),
      nextCode === undefined ? prop(id(node), 'c') : id(nextCode),
    );
    mesh.assign(prop(id(env.f), 'k'), prop(id(node), 'k'));
    mesh.assign(id(env.c), nextCode === undefined ? prop(id(node), 'c') : id(nextCode));
    mesh.assign(id(env.k), prop(id(node), 'k'));
    mesh.assign(id(env.pc), id(targetPc));
    if (nodePool !== undefined) {
      mesh.push(ifStmt(
        bin('!==', id(target), id(previous)),
        [expr(call(id(nodePool.nr), [
          prop(id(env.f), 'fid'),
          id(previous),
        ]))],
      ));
    }
    mesh.push(...(env.nodeAfterSwitch?.(id(previous), id(target)) ?? []));
    mesh.push(...fiberSlice(id(target), id(targetPc)));
    mesh.push(...hopStatements(id(target), id(previous), id(targetPc)));
    add(Op.MESH_JUMP, mesh.build());
  }
  if (env.features.hasChaos) {
    const chaos = new ArmBuilder(env);
    chaos.push(...(env.leaseBarrier?.() ?? []));
    const functionExpr = prop(id(env.f), 'fn');
    const nodeAt = (indexExpr: JsExpr): JsExpr =>
      index(prop(functionExpr, 'n'), indexExpr);
    const edge = chaos.local();
    const salt = chaos.local();
    const slots = chaos.local();
    const route = chaos.local();
    const hop = chaos.local();
    const result = chaos.local();
    const target = chaos.local();
    const targetPc = chaos.local();
    const node = chaos.local();
    const previous = chaos.local();
    const i = chaos.local();
    const key = env.features.hasRolling ? chaos.local() : undefined;
    if (key !== undefined) chaos.declare(key, lit(0), 'let');
    chaos.declare(edge, index(prop(functionExpr, 'x'), index(id(env.c), bin('+', id(env.pc), lit(1)))));
    chaos.declare(salt, bin('>>>', index(id(env.c), bin('+', id(env.pc), lit(2))), lit(0)));
    chaos.declare(slots, id(env.s), 'let');
    chaos.declare(route, id(salt), 'let');
    chaos.push(forRange(i, lit(0), bin('<', id(i), prop(id(edge), 'length')), increment(i), [
      decl(hop, index(id(edge), id(i))),
      decl(result, call(rawGlobal('_ch'), [
        index(id(hop), lit(0)),
        id(slots),
        index(id(hop), lit(1)),
        id(route),
        index(id(hop), lit(2)),
        ...(key === undefined ? [] : [index(id(hop), lit(3))]),
      ])),
      expr(assign(id(slots), prop(id(result), 's'))),
      expr(assign(id(route), prop(id(result), 'o'))),
      ...(key === undefined ? [] : [expr(assign(id(key), prop(id(result), 'k')))]),
    ]));
    chaos.declare(
      target,
      bin('%', bin('>>>', id(route), lit(16)), prop(prop(functionExpr, 'n'), 'length')),
    );
    chaos.declare(node, nodeAt(id(target)));
    chaos.declare(previous, prop(id(env.f), 'nd'));
    chaos.push(...(env.nodeBeforeSwitch?.(id(previous), id(target)) ?? []));
    chaos.assign(id(env.s), id(slots));
    chaos.assign(prop(id(env.f), 'sl'), id(slots));
    const nodePool = env.nodePool;
    const nextCode = nodePool === undefined ? undefined : chaos.local();
    if (nodePool !== undefined && nextCode !== undefined) {
      chaos.declare(
        nextCode,
        cond(
          bin('!==', id(target), id(previous)),
          call(id(nodePool.na), [prop(id(env.f), 'fid'), id(target)]),
          id(env.c),
        ),
      );
    }
    chaos.assign(prop(id(env.f), 'nd'), id(target));
    if (key !== undefined) {
      chaos.assign(prop(id(env.f), 'dk'), id(key));
      chaos.assign(prop(id(env.f), 'r'), bin('|', prop(id(node), 'r'), lit(0)));
    }
    if (env.features.hasEngines) {
      chaos.assign(prop(id(env.f), 'en'), bin('|', prop(id(node), 'e'), lit(0)));
    }
    chaos.assign(
      prop(id(env.f), 'c'),
      nextCode === undefined ? prop(id(node), 'c') : id(nextCode),
    );
    chaos.assign(prop(id(env.f), 'k'), prop(id(node), 'k'));
    chaos.assign(id(env.c), nextCode === undefined ? prop(id(node), 'c') : id(nextCode));
    chaos.assign(id(env.k), prop(id(node), 'k'));
    chaos.assign(
      id(env.pc),
      bin('%', bin('&', id(route), lit(65535)), prop(id(env.c), 'length')),
    );
    chaos.declare(targetPc, id(env.pc));
    if (nodePool !== undefined) {
      chaos.push(ifStmt(
        bin('!==', id(target), id(previous)),
        [expr(call(id(nodePool.nr), [
          prop(id(env.f), 'fid'),
          id(previous),
        ]))],
      ));
    }
    chaos.push(...(env.nodeAfterSwitch?.(id(previous), id(target)) ?? []));
    chaos.push(...fiberSlice(id(target), id(targetPc)));
    chaos.push(...hopStatements(id(target), id(previous), id(targetPc)));
    add(Op.CHAOS_JUMP, chaos.build());
  }
  add(Op.JLT, [
    expr(assign(
      id(env.pc),
      cond(
        bin('<',
          readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(1)))),
          readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2))))
        ),
        bin('+', id(env.pc), lit(4)),
        index(id(env.c), bin('+', id(env.pc), lit(3))),
      ),
    )),
  ]);
  add(Op.JGT, [
    expr(assign(
      id(env.pc),
      cond(
        bin('>',
          readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(1)))),
          readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2))))
        ),
        bin('+', id(env.pc), lit(4)),
        index(id(env.c), bin('+', id(env.pc), lit(3))),
      ),
    )),
  ]);
  add(Op.JSEQ, [
    expr(assign(
      id(env.pc),
      cond(
        bin('===',
          readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(1)))),
          readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2))))
        ),
        bin('+', id(env.pc), lit(4)),
        index(id(env.c), bin('+', id(env.pc), lit(3))),
      ),
    )),
  ]);
  add(Op.JBITNZ, [
    expr(assign(
      id(env.pc),
      cond(
        bin('!==',
          bin('&',
            readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(1)))),
            readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2))))
          ),
          lit(0),
        ),
        index(id(env.c), bin('+', id(env.pc), lit(3))),
        bin('+', id(env.pc), lit(4)),
      ),
    )),
  ]);

  const d = b.local();
  const v = b.local();
  b.declare(d, index(id(env.c), bin('+', id(env.pc), lit(1))));
  b.declare(v, readSlot(env, id(d)));
  b.push(writeSlot(
    env,
    id(d),
    bin('^', id(v), bin('>>>', id(v), readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))))),
  ));
  b.advance(3);
  add(Op.XOR_USHR, b.build());

  const rb = new ArmBuilder(env);
  const rd = rb.local();
  const rv = rb.local();
  const rsh = rb.local();
  rb.declare(rd, index(id(env.c), bin('+', id(env.pc), lit(1))));
  rb.declare(rv, readSlot(env, id(rd)));
  rb.declare(rsh, bin('&', readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))), lit(31)));
  rb.push(writeSlot(
    env,
    id(rd),
    bin('|',
      bin('<<', id(rv), id(rsh)),
      bin('>>>', id(rv), bin('&', bin('-', lit(32), id(rsh)), lit(31))),
    ),
  ));
  rb.advance(3);
  add(Op.ROTL, rb.build());

  const ab = new ArmBuilder(env);
  const ad = ab.local();
  ab.declare(ad, index(id(env.c), bin('+', id(env.pc), lit(1))));
  ab.push(writeSlot(
    env,
    id(ad),
    env.int32(
      'ADD_I32',
      readSlot(env, id(ad)),
      readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))),
    ),
  ));
  ab.jump(index(id(env.c), bin('+', id(env.pc), lit(3))));
  add(Op.ADD_JMP, ab.build());
}

function reloadFrame(env: NativeArmEnvironment): readonly JsStmt[] {
  return [
    expr(assign(id(env.c), prop(id(env.f), 'c'))),
    expr(assign(id(env.k), prop(id(env.f), 'k'))),
  ];
}

function reloadSlots(env: NativeArmEnvironment): readonly JsStmt[] {
  return [
    ...reloadFrame(env),
    expr(assign(id(env.s), prop(id(env.f), 'sl'))),
    expr(assign(id(env.tv), prop(id(env.f), 'tv'))),
  ];
}

function emitCalls(add: (opcode: number, body: readonly JsStmt[]) => void, env: NativeArmEnvironment): void {
  const { features } = env;
  const globalTypeError = (message: JsExpr): JsStmt =>
    throwStmt(newExpr({ kind: 'global', name: 'TypeError' }, [message]));
  const stringPlus = (value: JsExpr, suffix: string): JsExpr =>
    bin('+', call({ kind: 'global', name: 'String' }, [value]), lit(suffix));
  const functionCheck = (fn: JsExpr, message: JsExpr): JsStmt =>
    ifStmt(bin('!==', un('typeof', fn), lit('function')), [globalTypeError(message)]);

  {
    const b = new ArmBuilder(env);
    const d = b.local();
    const fid = b.local();
    const ac = b.local();
    const as = b.local();
    const ca = b.local();
    const i = b.local();
    b.push(...(env.leaseBarrier?.() ?? []));
    b.declare(d, index(id(env.c), bin('+', id(env.pc), lit(1))));
    b.declare(fid, index(id(env.c), bin('+', id(env.pc), lit(2))));
    b.declare(ac, index(id(env.c), bin('+', id(env.pc), lit(3))));
    b.declare(as, index(id(env.c), bin('+', id(env.pc), lit(4))));
    b.declare(ca, array([]));
    b.push(forRange(i, lit(0), bin('<', id(i), id(ac)), increment(i), [
      expr(call(prop(id(ca), 'push'), [readSlot(env, bin('+', id(as), id(i)))])),
    ]));
    if (features.hasAsync) {
      b.push(ifStmt(prop(index(b.env.helper('_P'), id(fid)), 'a'), [
        writeSlot(
          env,
          id(d),
          b.call('_sa', [id(env.ctx), id(fid), id(ca), array([]), un('void', lit(0)), un('void', lit(0))]),
        ),
        expr(assign(id(env.pc), bin('+', id(env.pc), lit(5)))),
        armBreak(env),
      ]));
    }
    b.push(expr(assign(prop(id(env.f), 'pc'), bin('+', id(env.pc), lit(5)))));
    b.push(expr(assign(
      id(env.f),
      b.call('enter', [id(fid), id(ca), id(d), un('void', lit(0))]),
    )));
    b.push(...reloadSlots(env));
    b.jump(lit(0));
    add(Op.CALL_DIRECT, b.build());
  }

  if (!features.needsClosures) return;

  {
    const b = new ArmBuilder(env);
    const d = b.local();
    const fn = b.local();
    const ac = b.local();
    const as = b.local();
    const ca = b.local();
    const i = b.local();
    const m = b.local();
    b.push(...(env.leaseBarrier?.() ?? []));
    b.declare(d, index(id(env.c), bin('+', id(env.pc), lit(1))));
    b.declare(fn, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))));
    b.declare(ac, index(id(env.c), bin('+', id(env.pc), lit(3))));
    b.declare(as, index(id(env.c), bin('+', id(env.pc), lit(4))));
    b.declare(ca, array([]));
    b.push(forRange(i, lit(0), bin('<', id(i), id(ac)), increment(i), [
      expr(call(prop(id(ca), 'push'), [readSlot(env, bin('+', id(as), id(i)))])),
    ]));
    b.declare(m, b.call('_gm', [id(fn)]));
    const t = b.local();
    const bt = b.local();
    const body: JsStmt[] = [
      decl(t, index(b.env.helper('_P'), prop(id(m), 'id'))),
      decl(bt, cond(prop(id(t), 'w'), prop(id(m), 'tv'), un('void', lit(0)))),
    ];
    if (features.hasAsync) {
      body.push(ifStmt(prop(id(t), 'a'), [
        writeSlot(
          env,
          id(d),
          b.call('_sa', [id(env.ctx), prop(id(m), 'id'), id(ca), prop(id(m), 'cells'), id(bt), prop(id(m), 'hm')]),
        ),
        expr(assign(id(env.pc), bin('+', id(env.pc), lit(5)))),
        armBreak(env),
      ]));
    }
    body.push(
      expr(assign(prop(id(env.f), 'pc'), bin('+', id(env.pc), lit(5)))),
      expr(assign(
        id(env.f),
        b.call('enter', [prop(id(m), 'id'), id(ca), id(d), id(bt), prop(id(m), 'cells'), un('void', lit(0)), prop(id(m), 'hm')]),
      )),
      ...reloadSlots(env),
      expr(assign(id(env.pc), lit(0))),
      armBreak(env),
    );
    b.push(ifStmt(bin('!==', id(m), un('void', lit(0))), body));
    b.push(functionCheck(id(fn), stringPlus(id(fn), ' is not a function')));
    b.push(writeSlot(env, id(d), call(prop(id(fn), 'apply'), [un('void', lit(0)), id(ca)])));
    b.advance(5);
    add(Op.CALL, b.build());
  }

  {
    const b = new ArmBuilder(env);
    const d = b.local();
    const fn = b.local();
    const ta = b.local();
    const ca = b.local();
    const m = b.local();
    b.push(...(env.leaseBarrier?.() ?? []));
    b.declare(d, index(id(env.c), bin('+', id(env.pc), lit(1))));
    b.declare(fn, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))));
    b.declare(ta, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(3)))));
    b.declare(ca, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(4)))));
    b.declare(m, b.call('_gm', [id(fn)]));
    const t = b.local();
    const bt = b.local();
    const body: JsStmt[] = [
      decl(t, index(b.env.helper('_P'), prop(id(m), 'id'))),
      decl(bt, cond(prop(id(t), 'w'), prop(id(m), 'tv'), id(ta))),
    ];
    if (features.hasAsync) {
      body.push(ifStmt(prop(id(t), 'a'), [
        writeSlot(
          env,
          id(d),
          b.call('_sa', [id(env.ctx), prop(id(m), 'id'), id(ca), prop(id(m), 'cells'), id(bt), prop(id(m), 'hm')]),
        ),
        expr(assign(id(env.pc), bin('+', id(env.pc), lit(5)))),
        armBreak(env),
      ]));
    }
    body.push(
      expr(assign(prop(id(env.f), 'pc'), bin('+', id(env.pc), lit(5)))),
      expr(assign(
        id(env.f),
        b.call('enter', [prop(id(m), 'id'), id(ca), id(d), id(bt), prop(id(m), 'cells'), un('void', lit(0)), prop(id(m), 'hm')]),
      )),
      ...reloadSlots(env),
      expr(assign(id(env.pc), lit(0))),
      armBreak(env),
    );
    b.push(ifStmt(bin('!==', id(m), un('void', lit(0))), body));
    b.push(functionCheck(id(fn), stringPlus(id(fn), ' is not a function')));
    b.push(writeSlot(env, id(d), call(prop(id(fn), 'apply'), [id(ta), id(ca)])));
    b.advance(5);
    add(Op.CALL_ARGS, b.build());
  }

  {
    const b = new ArmBuilder(env);
    const d = b.local();
    const rc = b.local();
    const ky = b.local();
    const ac = b.local();
    const as = b.local();
    const fn = b.local();
    const ca = b.local();
    const i = b.local();
    const m = b.local();
    b.push(...(env.leaseBarrier?.() ?? []));
    b.declare(d, index(id(env.c), bin('+', id(env.pc), lit(1))));
    b.declare(rc, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))));
    b.declare(ky, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(3)))));
    b.declare(ac, index(id(env.c), bin('+', id(env.pc), lit(4))));
    b.declare(as, index(id(env.c), bin('+', id(env.pc), lit(5))));
    b.push(ifStmt(bin('==', id(rc), lit(null)), [
      throwStmt(newExpr({ kind: 'global', name: 'TypeError' }, [
        bin('+', lit('Cannot read properties of '), call({ kind: 'global', name: 'String' }, [id(rc)])),
      ])),
    ]));
    b.declare(fn, index(id(rc), id(ky)));
    b.declare(ca, array([]));
    b.push(forRange(i, lit(0), bin('<', id(i), id(ac)), increment(i), [
      expr(call(prop(id(ca), 'push'), [readSlot(env, bin('+', id(as), id(i)))])),
    ]));
    b.declare(m, b.call('_gm', [id(fn)]));
    const t = b.local();
    const bt = b.local();
    const body: JsStmt[] = [
      decl(t, index(b.env.helper('_P'), prop(id(m), 'id'))),
      decl(bt, cond(prop(id(t), 'w'), prop(id(m), 'tv'), id(rc))),
    ];
    if (features.hasAsync) {
      body.push(ifStmt(prop(id(t), 'a'), [
        writeSlot(
          env,
          id(d),
          b.call('_sa', [id(env.ctx), prop(id(m), 'id'), id(ca), prop(id(m), 'cells'), id(bt), prop(id(m), 'hm')]),
        ),
        expr(assign(id(env.pc), bin('+', id(env.pc), lit(6)))),
        armBreak(env),
      ]));
    }
    body.push(
      expr(assign(prop(id(env.f), 'pc'), bin('+', id(env.pc), lit(6)))),
      expr(assign(
        id(env.f),
        b.call('enter', [prop(id(m), 'id'), id(ca), id(d), id(bt), prop(id(m), 'cells'), un('void', lit(0)), prop(id(m), 'hm')]),
      )),
      ...reloadSlots(env),
      expr(assign(id(env.pc), lit(0))),
      armBreak(env),
    );
    b.push(ifStmt(bin('!==', id(m), un('void', lit(0))), body));
    b.push(functionCheck(id(fn), stringPlus(id(ky), ' is not a function')));
    b.push(writeSlot(env, id(d), call(prop(id(fn), 'apply'), [id(rc), id(ca)])));
    b.advance(6);
    add(Op.CALL_METHOD, b.build());
  }

  {
    const b = new ArmBuilder(env);
    const target = index(id(env.c), bin('+', id(env.pc), lit(1)));
    b.push(writeSlot(env, target, b.call('_cc', [
      id(env.ctx),
      index(id(env.c), bin('+', id(env.pc), lit(2))),
      array([]),
      id(env.tv),
      prop(id(env.f), 'hm'),
    ])));
    b.advance(3);
    add(Op.MAKE_FUNCTION, b.build());
  }

  {
    const b = new ArmBuilder(env);
    const n = b.local();
    const st = b.local();
    const cs = b.local();
    const i = b.local();
    b.push(...(env.leaseBarrier?.() ?? []));
    b.declare(n, index(id(env.c), bin('+', id(env.pc), lit(3))));
    b.declare(st, index(id(env.c), bin('+', id(env.pc), lit(4))));
    b.declare(cs, array([]));
    b.push(forRange(i, lit(0), bin('<', id(i), id(n)), increment(i), [
      expr(call(prop(id(cs), 'push'), [readSlot(env, bin('+', id(st), id(i)))])),
    ]));
    b.push(writeSlot(
      env,
      index(id(env.c), bin('+', id(env.pc), lit(1))),
      b.call('_cc', [
        id(env.ctx),
        index(id(env.c), bin('+', id(env.pc), lit(2))),
        id(cs),
        id(env.tv),
        prop(id(env.f), 'hm'),
      ]),
    ));
    b.advance(5);
    add(Op.MAKE_CLOSURE, b.build());
  }

  {
    const b = new ArmBuilder(env);
    const m = b.local();
    b.declare(m, b.call('_gm', [readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(1))))]));
    b.push(ifStmt(bin('!==', id(m), un('void', lit(0))), [
      expr(assign(prop(id(m), 'hm'), readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))))),
    ]));
    b.advance(3);
    add(Op.SET_HOME, b.build());
  }

  const construct = (
    opcode: number,
    argsExpr: (b: ArmBuilder, d: SymId) => {
      readonly args: JsExpr;
      readonly advance: number;
    },
  ): void => {
    const b = new ArmBuilder(env);
    const d = b.local();
    const ct = b.local();
    b.declare(d, index(id(env.c), bin('+', id(env.pc), lit(1))));
    b.declare(ct, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))));
    b.push(ifStmt(bin('!==', b.call('_gm', [id(ct)]), un('void', lit(0))), [
      globalTypeError(lit('constructing virtualized functions is not supported yet')),
    ]));
    b.push(...(env.leaseBarrier?.() ?? []));
    const { args, advance } = argsExpr(b, d);
    if (features.needsClass) {
      const ins = b.local();
      const ow = b.local();
      const om = b.local();
      b.push(ifStmt(b.call('_ic', [id(ct)]), [
        decl(ins, call(prop({ kind: 'global', name: 'Object' }, 'create'), [prop(id(ct), 'prototype')])),
        decl(ow, id(ct), 'let'),
        whileStmt(
          bin('&&', bin('!==', id(ow), lit(null)), bin('===', prop(id(ow), 'ctor'), lit(null))),
          [expr(assign(id(ow), prop(id(ow), 'parent')))],
        ),
        ifStmt(
          bin('||', bin('===', id(ow), lit(null)), bin('===', prop(id(ow), 'ctor'), lit(null))),
          [
            writeSlot(env, id(d), id(ins)),
            expr(assign(id(env.pc), bin('+', id(env.pc), lit(advance)))),
            armBreak(env),
          ],
        ),
        decl(om, b.call('_gm', [prop(id(ow), 'ctor')])),
        expr(assign(prop(id(env.f), 'pc'), bin('+', id(env.pc), lit(advance)))),
        expr(assign(
          id(env.f),
          b.call('enter', [
            prop(id(om), 'id'),
            args,
            id(d),
            id(ins),
            prop(id(om), 'cells'),
            id(ins),
            prop(id(om), 'hm'),
            id(ow),
          ]),
        )),
        ...reloadSlots(env),
        expr(assign(id(env.pc), lit(0))),
        armBreak(env),
      ]));
    }
    b.push(functionCheck(id(ct), stringPlus(id(ct), ' is not a constructor')));
    b.push(writeSlot(
      env,
      id(d),
      call(prop({ kind: 'global', name: 'Reflect' }, 'construct'), [id(ct), args]),
    ));
    b.advance(advance);
    add(opcode, b.build());
  };

  construct(Op.NEW, (b, _d) => {
    const ac = b.local();
    const as = b.local();
    const ca = b.local();
    const i = b.local();
    b.declare(ac, index(id(env.c), bin('+', id(env.pc), lit(3))));
    b.declare(as, index(id(env.c), bin('+', id(env.pc), lit(4))));
    b.declare(ca, array([]));
    b.push(forRange(i, lit(0), bin('<', id(i), id(ac)), increment(i), [
      expr(call(prop(id(ca), 'push'), [readSlot(env, bin('+', id(as), id(i)))])),
    ]));
    return { args: id(ca), advance: 5 };
  });

  construct(Op.NEW_ARGS, (b, _d) => {
    const ca = b.local();
    b.declare(ca, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(3)))));
    return { args: id(ca), advance: 4 };
  });
}

function emitCells(add: (opcode: number, body: readonly JsStmt[]) => void, env: NativeArmEnvironment): void {
  add(Op.GET_THIS, [
    writeSlot(
      env,
      index(id(env.c), bin('+', id(env.pc), lit(1))),
      id(env.tv),
    ),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(2)))),
  ]);

  {
    const b = new ArmBuilder(env);
    b.push(writeSlot(
      env,
      index(id(env.c), bin('+', id(env.pc), lit(1))),
      object([{ key: 'value', value: readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))) }]),
    ));
    b.advance(3);
    add(Op.CELL_NEW, b.build());
  }

  {
    const b = new ArmBuilder(env);
    const cl = b.local();
    b.declare(cl, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))));
    b.push(ifStmt(bin('===', prop(id(cl), 'value'), b.helper('_T')), [
      throwStmt(newExpr({ kind: 'global', name: 'ReferenceError' }, [lit('TDZ')])),
    ]));
    b.push(writeSlot(
      env,
      index(id(env.c), bin('+', id(env.pc), lit(1))),
      prop(id(cl), 'value'),
    ));
    b.advance(3);
    add(Op.CELL_GET, b.build());
  }

  add(Op.CELL_SET, [
    expr(assign(
      prop(readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(1)))), 'value'),
      readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))),
    )),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(3)))),
  ]);
}

function emitClassAdd(
  add: (opcode: number, body: readonly JsStmt[]) => void,
  env: NativeArmEnvironment,
): void {
  const { features } = env;
  if (!features.needsClass) return;

  {
    const builder = new ArmBuilder(env);
    const ct = builder.local();
    const pr = builder.local();
    const nm = builder.local();
    builder.declare(ct, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))));
    builder.declare(pr, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(3)))));
    builder.declare(nm, builder.constAt(4));
    builder.push(ifStmt(
      bin('&&', bin('!==', id(pr), lit(null)), un('!', builder.call('_ic', [id(pr)]))),
      [throwStmt(newExpr({ kind: 'global', name: 'TypeError' }, [lit('Class extends value is not a constructor')]))],
    ));
    builder.push(writeSlot(
      env,
      index(id(env.c), bin('+', id(env.pc), lit(1))),
      newExpr(builder.helper('_Cls'), [id(ct), id(nm), id(pr)]),
    ));
    builder.advance(5);
    add(Op.MAKE_CLASS, builder.build());
  }

  add(Op.GET_SUPER, [
    writeSlot(
      env,
      index(id(env.c), bin('+', id(env.pc), lit(1))),
      call(prop({ kind: 'global', name: 'Reflect' }, 'get'), [
        call(env.helper('_sb'), [prop(id(env.f), 'hm')]),
        readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))),
        id(env.tv),
      ]),
    ),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(3)))),
  ]);

  {
    const builder = new ArmBuilder(env);
    const d = builder.local();
    const base = builder.local();
    const ky = builder.local();
    const ac = builder.local();
    const as = builder.local();
    const fn = builder.local();
    const ca = builder.local();
    const i = builder.local();
    const m = builder.local();
    builder.push(...(env.leaseBarrier?.() ?? []));
    builder.declare(d, index(id(env.c), bin('+', id(env.pc), lit(1))));
    builder.declare(base, builder.call('_sb', [prop(id(env.f), 'hm')]));
    builder.declare(ky, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))));
    builder.declare(ac, index(id(env.c), bin('+', id(env.pc), lit(3))));
    builder.declare(as, index(id(env.c), bin('+', id(env.pc), lit(4))));
    builder.declare(fn, call(prop({ kind: 'global', name: 'Reflect' }, 'get'), [id(base), id(ky), id(env.tv)]));
    builder.declare(ca, array([]));
    builder.push(forRange(i, lit(0), bin('<', id(i), id(ac)), increment(i), [
      expr(call(prop(id(ca), 'push'), [readSlot(env, bin('+', id(as), id(i)))])),
    ]));
    builder.declare(m, builder.call('_gm', [id(fn)]));
    const t = builder.local();
    const bt = builder.local();
    const body: JsStmt[] = [
      decl(t, index(builder.env.helper('_P'), prop(id(m), 'id'))),
      decl(bt, cond(prop(id(t), 'w'), prop(id(m), 'tv'), id(env.tv))),
    ];
    if (features.hasAsync) {
      body.push(ifStmt(prop(id(t), 'a'), [
        writeSlot(
          env,
          id(d),
          builder.call('_sa', [id(env.ctx), prop(id(m), 'id'), id(ca), prop(id(m), 'cells'), id(bt), prop(id(m), 'hm')]),
        ),
        expr(assign(id(env.pc), bin('+', id(env.pc), lit(5)))),
        armBreak(env),
      ]));
    }
    body.push(
      expr(assign(prop(id(env.f), 'pc'), bin('+', id(env.pc), lit(5)))),
      expr(assign(
        id(env.f),
        builder.call('enter', [prop(id(m), 'id'), id(ca), id(d), id(bt), prop(id(m), 'cells'), un('void', lit(0)), prop(id(m), 'hm')]),
      )),
      ...reloadSlots(env),
      expr(assign(id(env.pc), lit(0))),
      armBreak(env),
    );
    builder.push(ifStmt(bin('!==', id(m), un('void', lit(0))), body));
    builder.push(ifStmt(bin('!==', un('typeof', id(fn)), lit('function')), [
      throwStmt(newExpr({ kind: 'global', name: 'TypeError' }, [
        bin('+', call({ kind: 'global', name: 'String' }, [id(ky)]), lit(' is not a function')),
      ])),
    ]));
    builder.push(writeSlot(
      env,
      id(d),
      call(prop(id(fn), 'apply'), [id(env.tv), id(ca)]),
    ));
    builder.advance(5);
    add(Op.CALL_SUPER, builder.build());
  }

  {
    const builder = new ArmBuilder(env);
    const d = builder.local();
    const ac = builder.local();
    const as = builder.local();
    const ow = builder.local();
    const t = builder.local();
    const tm = builder.local();
    const ca = builder.local();
    const i = builder.local();
    builder.push(...(env.leaseBarrier?.() ?? []));
    builder.declare(d, index(id(env.c), bin('+', id(env.pc), lit(1))));
    builder.declare(ac, index(id(env.c), bin('+', id(env.pc), lit(2))));
    builder.declare(as, index(id(env.c), bin('+', id(env.pc), lit(3))));
    builder.declare(ow, prop(id(env.f), 'cc'));
    builder.push(ifStmt(
      bin('||', bin('===', id(ow), lit(null)), bin('===', prop(id(ow), 'parent'), lit(null))),
      [throwStmt(newExpr({ kind: 'global', name: 'TypeError' }, [lit('super() invalid')]))],
    ));
    builder.push(ifStmt(prop(id(env.f), 'sc'), [
      throwStmt(newExpr({ kind: 'global', name: 'ReferenceError' }, [lit('Super constructor may only be called once')])),
    ]));
    builder.assign(prop(id(env.f), 'sc'), lit(true));
    builder.declare(t, prop(id(ow), 'parent'), 'let');
    builder.push(whileStmt(
      bin('&&', bin('!==', id(t), lit(null)), bin('===', prop(id(t), 'ctor'), lit(null))),
      [expr(assign(id(t), prop(id(t), 'parent')))],
    ));
    builder.push(ifStmt(
      bin('||', bin('===', id(t), lit(null)), bin('===', prop(id(t), 'ctor'), lit(null))),
      [
        writeSlot(env, id(d), id(env.tv)),
        expr(assign(id(env.pc), bin('+', id(env.pc), lit(4)))),
        armBreak(env),
      ],
    ));
    builder.declare(tm, builder.call('_gm', [prop(id(t), 'ctor')]));
    builder.declare(ca, array([]));
    builder.push(forRange(i, lit(0), bin('<', id(i), id(ac)), increment(i), [
      expr(call(prop(id(ca), 'push'), [readSlot(env, bin('+', id(as), id(i)))])),
    ]));
    builder.push(expr(assign(prop(id(env.f), 'pc'), bin('+', id(env.pc), lit(4)))));
    builder.push(expr(assign(
      id(env.f),
      builder.call('enter', [
        prop(id(tm), 'id'),
        id(ca),
        id(d),
        id(env.tv),
        prop(id(tm), 'cells'),
        id(env.tv),
        prop(id(tm), 'hm'),
        id(t),
      ]),
    )));
    builder.push(...reloadSlots(env));
    builder.jump(lit(0));
    add(Op.SUPER_CALL, builder.build());
  }

  {
    const builder = new ArmBuilder(env);
    const d = builder.local();
    const ca = builder.local();
    const ow = builder.local();
    const t = builder.local();
    const tm = builder.local();
    builder.push(...(env.leaseBarrier?.() ?? []));
    builder.declare(d, index(id(env.c), bin('+', id(env.pc), lit(1))));
    builder.declare(ca, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))));
    builder.declare(ow, prop(id(env.f), 'cc'));
    builder.push(ifStmt(
      bin('||', bin('===', id(ow), lit(null)), bin('===', prop(id(ow), 'parent'), lit(null))),
      [throwStmt(newExpr({ kind: 'global', name: 'TypeError' }, [lit('super() invalid')]))],
    ));
    builder.push(ifStmt(prop(id(env.f), 'sc'), [
      throwStmt(newExpr({ kind: 'global', name: 'ReferenceError' }, [lit('Super constructor may only be called once')])),
    ]));
    builder.assign(prop(id(env.f), 'sc'), lit(true));
    builder.declare(t, prop(id(ow), 'parent'), 'let');
    builder.push(whileStmt(
      bin('&&', bin('!==', id(t), lit(null)), bin('===', prop(id(t), 'ctor'), lit(null))),
      [expr(assign(id(t), prop(id(t), 'parent')))],
    ));
    builder.push(ifStmt(
      bin('||', bin('===', id(t), lit(null)), bin('===', prop(id(t), 'ctor'), lit(null))),
      [
        writeSlot(env, id(d), id(env.tv)),
        expr(assign(id(env.pc), bin('+', id(env.pc), lit(3)))),
        armBreak(env),
      ],
    ));
    builder.declare(tm, builder.call('_gm', [prop(id(t), 'ctor')]));
    builder.push(expr(assign(prop(id(env.f), 'pc'), bin('+', id(env.pc), lit(3)))));
    builder.push(expr(assign(
      id(env.f),
      builder.call('enter', [
        prop(id(tm), 'id'),
        id(ca),
        id(d),
        id(env.tv),
        prop(id(tm), 'cells'),
        id(env.tv),
        prop(id(tm), 'hm'),
        id(t),
      ]),
    )));
    builder.push(...reloadSlots(env));
    builder.jump(lit(0));
    add(Op.SUPER_CALL_ARGS, builder.build());
  }
}

function emitFrames(add: (opcode: number, body: readonly JsStmt[]) => void, env: NativeArmEnvironment): void {
  const { features } = env;

  {
    const b = new ArmBuilder(env);
    const v = b.local();
    b.declare(v, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(1)))));
    b.push(ifStmt(
      bin('||',
        bin('===', id(v), lit(null)),
        bin('&&',
          bin('!==', un('typeof', id(v)), lit('object')),
          bin('!==', un('typeof', id(v)), lit('function')),
        ),
      ),
      [throwStmt(newExpr({ kind: 'global', name: 'TypeError' }, [lit('Super constructor must return an object')]))],
    ));
    b.assign(id(env.tv), id(v));
    b.assign(prop(id(env.f), 'tv'), id(v));
    b.push(ifStmt(bin('!==', prop(id(env.f), 'ct'), un('void', lit(0))), [
      expr(assign(prop(id(env.f), 'ct'), id(v))),
    ]));
    b.advance(2);
    add(Op.SET_THIS, b.build());
  }

  {
    const b = new ArmBuilder(env);
    b.push(expr({
      kind: 'assign',
      op: '??=',
      target: prop(id(env.f), 'ao'),
      value: b.call('_ca', [prop(id(env.f), 'a')]),
    }));
    b.push(writeSlot(
      env,
      index(id(env.c), bin('+', id(env.pc), lit(1))),
      prop(id(env.f), 'ao'),
    ));
    b.advance(2);
    add(Op.GET_ARGS, b.build());
  }

  {
    const b = new ArmBuilder(env);
    const v = b.local();
    b.declare(v, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(1)))));
    b.push(ifStmt(
      bin('||',
        bin('===', id(v), lit(null)),
        bin('&&',
          bin('!==', un('typeof', id(v)), lit('object')),
          bin('!==', un('typeof', id(v)), lit('function')),
        ),
      ),
      [throwStmt(newExpr({ kind: 'global', name: 'TypeError' }, [lit('Iterator result is not an object')]))],
    ));
    b.advance(2);
    add(Op.REQUIRE_OBJECT, b.build());
  }

  add(Op.REST_ARGS, [
    writeSlot(
      env,
      index(id(env.c), bin('+', id(env.pc), lit(1))),
      call(prop(prop(id(env.f), 'a'), 'slice'), [
        index(id(env.c), bin('+', id(env.pc), lit(2))),
      ]),
    ),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(3)))),
  ]);

  add(Op.ARRAY_REST, [
    writeSlot(
      env,
      index(id(env.c), bin('+', id(env.pc), lit(1))),
      call(env.helper('_ar'), [
        readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))),
        index(id(env.c), bin('+', id(env.pc), lit(3))),
      ]),
    ),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(4)))),
  ]);

  add(Op.OBJECT_REST, [
    writeSlot(
      env,
      index(id(env.c), bin('+', id(env.pc), lit(1))),
      call(env.helper('_or'), [
        readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))),
        readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(3)))),
      ]),
    ),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(4)))),
  ]);

  add(Op.NEW_REGEXP, [
    writeSlot(
      env,
      index(id(env.c), bin('+', id(env.pc), lit(1))),
      newExpr({ kind: 'global', name: 'RegExp' }, [
        env.readConst(index(id(env.c), bin('+', id(env.pc), lit(2)))),
        env.readConst(index(id(env.c), bin('+', id(env.pc), lit(3)))),
      ]),
    ),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(4)))),
  ]);

  {
    const b = new ArmBuilder(env);
    const v = b.local();
    const ca = b.local();
    b.declare(v, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(1)))), 'let');
    b.push(ifStmt(
      bin('&&',
        bin('!==', prop(id(env.f), 'ct'), un('void', lit(0))),
        bin('||',
          bin('===', id(v), lit(null)),
          bin('&&',
            bin('!==', un('typeof', id(v)), lit('object')),
            bin('!==', un('typeof', id(v)), lit('function')),
          ),
        ),
      ),
      [expr(assign(id(v), prop(id(env.f), 'ct')))],
    ));
    if (env.release !== undefined) {
      b.push(expr(call(id(env.release), [id(env.f)])));
    }
    if (env.perCall === true) {
      b.push(expr(call(env.helper('_xl'), [id(env.f)])));
    }
    b.push(expr(call(prop(id(env.fs), 'pop'), [])));
    const nodePool = env.nodePool;
    if (nodePool !== undefined) {
      b.push(expr(call(id(nodePool.nr), [
        prop(id(env.f), 'fid'),
        prop(id(env.f), 'nd'),
      ])));
    }
    b.declare(ca, index(id(env.fs), bin('-', prop(id(env.fs), 'length'), lit(1))));
    const root: JsStmt[] = [];
    if (features.hasAsync) {
      root.push(ifStmt(bin('!==', prop(id(env.ex), 'cap'), lit(null)), [
        expr(call(prop(prop(id(env.ex), 'cap'), 'rs'), [id(v)])),
        ret(object([{ key: 'k', value: lit(1) }])),
      ]));
    }
    root.push(ret(object([{ key: 'k', value: lit(0) }, { key: 'v', value: id(v) }])));
    b.push(ifStmt(bin('===', id(ca), un('void', lit(0))), root));
    b.assign(index(prop(id(ca), 'sl'), prop(id(env.f), 'rd')), id(v));
    if (nodePool !== undefined) {
      b.push(ifStmt(
        bin('!==', prop(prop(id(ca), 'fn'), 'n'), un('void', lit(0))),
        [expr(assign(prop(id(ca), 'c'), call(id(nodePool.ne), [
          prop(id(ca), 'fid'),
          prop(id(ca), 'nd'),
        ])))],
      ));
    }
    b.assign(id(env.f), id(ca));
    b.assign(id(env.c), prop(id(ca), 'c'));
    b.assign(id(env.k), prop(id(ca), 'k'));
    b.assign(id(env.s), prop(id(ca), 'sl'));
    b.assign(id(env.tv), prop(id(ca), 'tv'));
    b.assign(id(env.pc), prop(id(ca), 'pc'));
    add(Op.RET, b.build());
  }

  if (features.hasAsync) {
    const b = new ArmBuilder(env);
    const d = b.local();
    const pr = b.local();
    const rp = b.local();
    b.declare(d, index(id(env.c), bin('+', id(env.pc), lit(1))));
    b.declare(pr, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))));
    b.declare(rp, index(id(env.c), bin('+', id(env.pc), lit(3))));
    b.push(ifStmt(bin('===', prop(id(env.ex), 'cap'), lit(null)), [
      throwStmt(newExpr({ kind: 'global', name: 'TypeError' }, [lit('await outside async')])),
    ]));
    b.push(...(env.leaseBarrier?.() ?? []));
    if (env.hops !== undefined) {
      b.assign(prop(id(env.f), 'aw'), lit(1));
    }
    b.assign(prop(id(env.f), 'pc'), id(rp));
    b.push(ret(object([
      { key: 'k', value: lit(2) },
      {
        key: 'r',
        value: object([
          { key: 'fs', value: id(env.fs) },
          { key: 'f', value: id(env.f) },
          { key: 'dst', value: id(d) },
          { key: 'ap', value: id(env.pc) },
          { key: 'rp', value: id(rp) },
          { key: 'pr', value: id(pr) },
          { key: 'cap', value: prop(id(env.ex), 'cap') },
        ]),
      },
    ])));
    add(Op.AWAIT, b.build());
  }
}

function emitAnyValues(add: (opcode: number, body: readonly JsStmt[]) => void, env: NativeArmEnvironment): void {
  const { features } = env;
  const binary4 = (op: string): readonly JsStmt[] => [
    writeSlot(
      env,
      index(id(env.c), bin('+', id(env.pc), lit(1))),
      bin(op,
        readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))),
        readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(3))))
      ),
    ),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(4)))),
  ];
  const unary3 = (transform: (value: JsExpr) => JsExpr): readonly JsStmt[] => [
    writeSlot(
      env,
      index(id(env.c), bin('+', id(env.pc), lit(1))),
      transform(readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2))))),
    ),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(3)))),
  ];

  add(Op.ADD_ANY, binary4('+'));
  add(Op.SUB_ANY, binary4('-'));
  add(Op.MUL_ANY, binary4('*'));
  add(Op.DIV_ANY, binary4('/'));
  add(Op.MOD_ANY, binary4('%'));
  add(Op.POW_ANY, binary4('**'));
  add(Op.EQ, binary4('=='));
  add(Op.NEQ, binary4('!='));
  add(Op.SNEQ, binary4('!=='));
  add(Op.NEG, unary3((value) => un('-', value)));
  add(Op.POS, unary3((value) => un('+', value)));
  add(Op.NOT, unary3((value) => un('!', value)));
  add(Op.BIT_NOT, unary3((value) => un('~', value)));

  {
    const b = new ArmBuilder(env);
    const v = b.local();
    b.declare(v, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))));
    b.push(ifStmt(bin('===', id(v), b.helper('_T')), [
      throwStmt(newExpr({ kind: 'global', name: 'ReferenceError' }, [lit('TDZ')])),
    ]));
    const typeOf = un('typeof', id(v));
    b.push(writeSlot(
      env,
      index(id(env.c), bin('+', id(env.pc), lit(1))),
      features.needsClass
        ? cond(b.call('_ic', [id(v)]), lit('function'), typeOf)
        : typeOf,
    ));
    b.advance(3);
    add(Op.TYPEOF, b.build());
  }

  add(Op.LOAD_GLOBAL, [
    writeSlot(
      env,
      index(id(env.c), bin('+', id(env.pc), lit(1))),
      call(env.helper('_lg'), [
        id(env.ctx),
        env.readConst(index(id(env.c), bin('+', id(env.pc), lit(2)))),
      ]),
    ),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(3)))),
  ]);

  add(Op.STORE_GLOBAL, [
    expr(call(env.helper('_sg'), [
      id(env.ctx),
      env.readConst(index(id(env.c), bin('+', id(env.pc), lit(1)))),
      readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))),
      bin('!==', index(id(env.c), bin('+', id(env.pc), lit(3))), lit(0)),
    ])),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(4)))),
  ]);

  add(Op.TYPEOF_GLOBAL, [
    writeSlot(
      env,
      index(id(env.c), bin('+', id(env.pc), lit(1))),
      call(env.helper('_tg'), [
        id(env.ctx),
        env.readConst(index(id(env.c), bin('+', id(env.pc), lit(2)))),
      ]),
    ),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(3)))),
  ]);

  add(Op.LOAD_UNINIT, [
    writeSlot(
      env,
      index(id(env.c), bin('+', id(env.pc), lit(1))),
      env.helper('_T'),
    ),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(2)))),
  ]);

  add(Op.CHECK_TDZ, [
    ifStmt(
      bin('===', readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(1)))), env.helper('_T')),
      [throwStmt(newExpr({ kind: 'global', name: 'ReferenceError' }, [lit('TDZ')]))],
    ),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(2)))),
  ]);

  {
    const b = new ArmBuilder(env);
    const t = b.local();
    b.declare(t, index(id(env.c), bin('+', id(env.pc), lit(1))));
    b.push(writeSlot(env, id(t), b.call('_sn', [readSlot(env, id(t)), lit(1)])));
    b.advance(2);
    add(Op.INC, b.build());
  }

  {
    const b = new ArmBuilder(env);
    const t = b.local();
    b.declare(t, index(id(env.c), bin('+', id(env.pc), lit(1))));
    b.push(writeSlot(env, id(t), b.call('_sn', [readSlot(env, id(t)), lit(-1)])));
    b.advance(2);
    add(Op.DEC, b.build());
  }

  {
    const b = new ArmBuilder(env);
    const d = b.local();
    const r = b.local();
    const o = b.local();
    b.declare(d, index(id(env.c), bin('+', id(env.pc), lit(1))));
    b.declare(r, index(id(env.c), bin('+', id(env.pc), lit(2))));
    b.declare(o, b.call('_tn', [readSlot(env, id(r))]));
    b.push(ifStmt(bin('!==', id(d), id(r)), [writeSlot(env, id(d), id(o))]));
    b.push(writeSlot(
      env,
      id(r),
      cond(
        bin('===', un('typeof', id(o)), lit('bigint')),
        bin('+', id(o), lit(1n)),
        bin('+', id(o), lit(1)),
      ),
    ));
    b.advance(3);
    add(Op.POST_INC, b.build());
  }

  {
    const b = new ArmBuilder(env);
    const d = b.local();
    const r = b.local();
    const o = b.local();
    b.declare(d, index(id(env.c), bin('+', id(env.pc), lit(1))));
    b.declare(r, index(id(env.c), bin('+', id(env.pc), lit(2))));
    b.declare(o, b.call('_tn', [readSlot(env, id(r))]));
    b.push(ifStmt(bin('!==', id(d), id(r)), [writeSlot(env, id(d), id(o))]));
    b.push(writeSlot(
      env,
      id(r),
      cond(
        bin('===', un('typeof', id(o)), lit('bigint')),
        bin('-', id(o), lit(1n)),
        bin('-', id(o), lit(1)),
      ),
    ));
    b.advance(3);
    add(Op.POST_DEC, b.build());
  }

  add(Op.THROW, [
    throwStmt(readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(1))))),
  ]);

  add(Op.OBJ_NEW, [
    writeSlot(
      env,
      index(id(env.c), bin('+', id(env.pc), lit(1))),
      object([]),
    ),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(2)))),
  ]);

  add(Op.OBJ_SPREAD, [
    expr(call(env.helper('_cp'), [
      readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(1)))),
      readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))),
    ])),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(3)))),
  ]);

  {
    const b = new ArmBuilder(env);
    const n = b.local();
    const st = b.local();
    const a = b.local();
    const i = b.local();
    b.declare(n, index(id(env.c), bin('+', id(env.pc), lit(2))));
    b.declare(st, index(id(env.c), bin('+', id(env.pc), lit(3))));
    b.declare(a, array([]));
    b.push(...(env.leaseBarrier?.() ?? []));
    b.push(forRange(i, lit(0), bin('<', id(i), id(n)), increment(i), [
      expr(call(prop(id(a), 'push'), [readSlot(env, bin('+', id(st), id(i)))])),
    ]));
    b.push(writeSlot(env, index(id(env.c), bin('+', id(env.pc), lit(1))), id(a)));
    b.advance(4);
    add(Op.ARR_NEW, b.build());
  }

  add(Op.ARR_PUSH, [
    expr(call(prop(readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(1)))), 'push'), [
      readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))),
    ])),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(3)))),
  ]);

  {
    const b = new ArmBuilder(env);
    const t = b.local();
    const ky = b.local();
    b.declare(t, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))));
    b.declare(ky, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(3)))));
    b.push(ifStmt(bin('==', id(t), lit(null)), [
      throwStmt(newExpr({ kind: 'global', name: 'TypeError' }, [
        bin('+', lit('Cannot read properties of '), call({ kind: 'global', name: 'String' }, [id(t)])),
      ])),
    ]));
    b.push(writeSlot(env, index(id(env.c), bin('+', id(env.pc), lit(1))), index(id(t), id(ky))));
    b.advance(4);
    add(Op.GET_PROP, b.build());
  }

  {
    const b = new ArmBuilder(env);
    const t = b.local();
    const ky = b.local();
    b.declare(t, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(1)))));
    b.declare(ky, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))));
    b.push(ifStmt(
      bin('&&',
        un('!', call(prop({ kind: 'global', name: 'Reflect' }, 'set'), [
          id(t),
          id(ky),
          readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(3)))),
        ])),
        index(id(env.c), bin('+', id(env.pc), lit(4))),
      ),
      [throwStmt(newExpr({ kind: 'global', name: 'TypeError' }, [lit('Cannot assign to read only property')]))],
    ));
    b.advance(5);
    add(Op.SET_PROP, b.build());
  }

  {
    const b = new ArmBuilder(env);
    const t = b.local();
    const ky = b.local();
    const ok = b.local();
    b.declare(t, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))));
    b.declare(ky, readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(3)))));
    b.push(ifStmt(bin('==', id(t), lit(null)), [
      throwStmt(newExpr({ kind: 'global', name: 'TypeError' }, [lit('Cannot convert undefined or null to object')])),
    ]));
    b.declare(ok, call(prop({ kind: 'global', name: 'Reflect' }, 'deleteProperty'), [
      newExpr({ kind: 'global', name: 'Object' }, [id(t)]),
      id(ky),
    ]));
    b.push(ifStmt(
      bin('&&', un('!', id(ok)), index(id(env.c), bin('+', id(env.pc), lit(4)))),
      [throwStmt(newExpr({ kind: 'global', name: 'TypeError' }, [lit('Cannot delete property')]))],
    ));
    b.push(writeSlot(env, index(id(env.c), bin('+', id(env.pc), lit(1))), id(ok)));
    b.advance(5);
    add(Op.DEL_PROP, b.build());
  }

  add(Op.IN, [
    writeSlot(
      env,
      index(id(env.c), bin('+', id(env.pc), lit(1))),
      call(prop({ kind: 'global', name: 'Reflect' }, 'has'), [
        readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(3)))),
        readSlot(env, index(id(env.c), bin('+', id(env.pc), lit(2)))),
      ]),
    ),
    expr(assign(id(env.pc), bin('+', id(env.pc), lit(4)))),
  ]);
}

/** Builds every natively emitted scalar arm, in ISA order. */
export function buildNativeArmMap(
  env: NativeArmEnvironment,
): Map<number, readonly JsStmt[]> {
  const arms = new Map<number, readonly JsStmt[]>();
  const add = (opcode: number, body: readonly JsStmt[]): void => {
    if (!arms.has(opcode)) arms.set(opcode, body);
  };
  emitArithmetic(add, env);
  emitControlFlow(add, env);
  emitCalls(add, env);
  emitCells(add, env);
  emitClassAdd(add, env);
  emitFrames(add, env);
  emitAnyValues(add, env);
  return arms;
}

function superopExpression(
  op: number,
  left: JsExpr,
  right: JsExpr,
  env: NativeArmEnvironment,
): JsExpr {
  switch (op) {
    case Op.ADD_I32:
      return env.int32('ADD_I32', left, right);
    case Op.SUB_I32:
      return env.int32('SUB_I32', left, right);
    case Op.BIT_XOR:
      return env.int32('BIT_XOR', left, right);
    case Op.MUL_I32:
      return bin('|', bin('*', left, right), lit(0));
    case Op.IMUL32:
      return env.imul32(left, right);
    case Op.BIT_AND:
      return bin('&', left, right);
    case Op.BIT_OR:
      return bin('|', left, right);
    case Op.SHL:
      return bin('<<', left, right);
    case Op.SHR:
      return bin('>>', left, right);
    case Op.USHR:
      return bin('>>>', left, right);
    default:
      throw new RangeError(`unsupported superop step ${String(op)}`);
  }
}

/** Emits one inlined arm per fused spec (`V2-4a`). */
export function buildNativeSuperopArms(
  superops: readonly DynamicSuperopSpec[] | undefined,
  used: ReadonlySet<number>,
  env: NativeArmEnvironment,
): Map<number, readonly JsStmt[]> {
  const arms = new Map<number, readonly JsStmt[]>();
  if (superops === undefined) return arms;
  for (const spec of superops) {
    if (!used.has(spec.id)) continue;
    arms.set(spec.id, buildSuperopArm(spec, env));
  }
  return arms;
}

function buildSuperopArm(
  spec: DynamicSuperopSpec,
  env: NativeArmEnvironment,
): readonly JsStmt[] {
  if (spec.template !== undefined) return buildColdSuperopArm(spec, env);
  const b = new ArmBuilder(env);
  const temps = new Map<number, SymId>();
  const word = (arg: DynamicSuperopArg): JsExpr => {
    if (arg.kind !== 'operand') {
      throw new RangeError('superop temp used as an operand word');
    }
    return index(
      id(env.c),
      bin('+', id(env.pc), lit(1 + arg.index)),
    );
  };
  const read = (arg: DynamicSuperopArg): JsExpr => {
    if (arg.kind === 'temp') {
      const sym = temps.get(arg.index);
      if (sym === undefined) {
        throw new RangeError(`superop temp _t${String(arg.index)} read before assignment`);
      }
      return id(sym);
    }
    return readSlot(env, word(arg));
  };

  for (const entry of spec.steps) {
    const value =
      entry.op === Op.MOV
        ? read(entry.inputs[0]!)
        : superopExpression(entry.op, read(entry.inputs[0]!), read(entry.inputs[1]!), env);
    if (entry.dst.kind === 'temp') {
      const sym = env.fresh();
      temps.set(entry.dst.index, sym);
      b.declare(sym, value);
    } else {
      b.push(writeSlot(env, word(entry.dst), value));
    }
  }
  b.advance(1 + spec.operands.length);
  return b.build();
}

/** Emits one cold semantic arm (`V2-8b-2`); `'C'` operands read the pool. */
function buildColdSuperopArm(
  spec: DynamicSuperopSpec,
  env: NativeArmEnvironment,
): readonly JsStmt[] {
  const b = new ArmBuilder(env);
  const word = (at: number): JsExpr =>
    index(id(env.c), bin('+', id(env.pc), lit(1 + at)));
  const slot = (at: number): JsExpr => readSlot(env, word(at));
  const constant = (at: number): JsExpr => env.readConst(word(at));
  const store = (at: number, value: JsExpr): void => {
    b.push(writeSlot(env, word(at), value));
  };
  const checkNull = (value: SymId): void => {
    b.push(ifStmt(bin('==', id(value), lit(null)), [
      throwStmt(newExpr({ kind: 'global', name: 'TypeError' }, [
        bin('+', lit('Cannot read properties of '), call({ kind: 'global', name: 'String' }, [
          id(value),
        ])),
      ])),
    ]));
  };

  switch (spec.template) {
    case 'load-global-prop': {
      const obj = b.local();
      b.declare(obj, call(env.helper('_lg'), [id(env.ctx), constant(1)]));
      checkNull(obj);
      store(0, index(id(obj), constant(2)));
      break;
    }
    case 'get-prop-const': {
      const obj = b.local();
      b.declare(obj, slot(1));
      checkNull(obj);
      store(0, index(id(obj), constant(2)));
      break;
    }
    case 'const-add-i32':
      store(0, env.int32('ADD_I32', slot(1), constant(2)));
      break;
    default:
      throw new RangeError(`unsupported cold superop template ${String(spec.template)}`);
  }

  b.advance(1 + spec.operands.length);
  return b.build();
}

export { ArmBuilder as NativeArmBuilder };
