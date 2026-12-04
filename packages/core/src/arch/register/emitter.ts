import { deriveSubSeed } from '../../mutation/seed.js';
import { createSeededPrng } from '../../mutation/prng.js';
import { base64Encode } from '../../pack/base64.js';
import {
  buildBlindedStringTable,
  maskedStringBytes,
  type StringBlindingMode,
} from '../../pack/blind.js';
import type { PackedProgram } from '../../pack/index.js';
import type { EngineMaps } from '../../isa/maps.js';
import type { ProgramAnalysis } from '../../runtime/analysis.js';
import { emitChaosSupport } from '../../runtime/codegen/chaos.js';
import { emitIntegritySupport } from '../../runtime/codegen/integrity.js';
import { emitNodePoolSupport } from '../../runtime/codegen/pool.js';
import { emitPerCallSupport } from '../../runtime/codegen/percall.js';
import { emitUnpackDecoder } from '../../runtime/codegen/unpack.js';
import type { MbaOptions } from '../../runtime/codegen/mba.js';
import { selectMergeGroups } from '../../runtime/codegen/merge.js';
import {
  hasSynthesisTarget,
  type SynthesisOptions,
} from '../../runtime/codegen/synthesis.js';
import { detectRuntimeFeatures, type RuntimeFeatures } from '../../runtime/features.js';
import { DEFAULT_MAX_RESIDENT_NODES } from '../../runtime/pool.js';
import type {
  AsyncHopPolicy,
  ChaosEngineId,
  FiberPolicy,
  PerCallPolicy,
  TamperPolicy,
  VmFunction,
  VmNodeCode,
  VmProgram,
} from '../../runtime/types.js';
import { collectUsedOpcodes } from '../../runtime/used.js';
import {
  buildArgsHelpers,
  buildBlindHelper,
  buildClassHelpers,
  buildClosureHelpers,
  buildFiberHelper,
  buildGlobalHelpers,
  buildHandlerHelpers,
  buildMeshHelpers,
  buildNumericHelpers,
  buildSynthesisHelper,
  buildTdzHelper,
  emitFnv1aMixHelper,
  type RuntimeHelperBuild,
} from '../../codec/runtime-helpers.js';
import {
  createRuntimeBuildSession,
  type FrameSymbols,
  type RuntimeBuildContext,
} from '../../js-ast/context.js';
import type { JsExpr, JsStmt, SymId } from '../../js-ast/nodes.js';
import { printExpression, printStatements } from '../../js-ast/printer.js';
import {
  buildReleaseFunction,
  buildFrameEnter,
} from '../../pipeline/lifecycle.js';
import {
  composeInt32Binary,
  composeReadConst,
} from '../../pipeline/runner.js';
import type { RuntimeHooks } from '../../pipeline/types.js';
import { buildNativeArmMap, buildNativeSuperopArms, type NativeArmEnvironment } from './arms.js';
import { wrapInt32Mba, type Int32Op } from './mba.js';
import { buildMergedArm } from './merge.js';

/**
 * Register runtime emitter (`V2-4a`).
 *
 * Emits a standalone, single-node register runtime entirely through the
 * hygienic JsAst. Handler bodies are native (`arms.ts`), so every constant read
 * and Int32 binary goes through the shared `readConst`/`emitInt32Binary`
 * interceptors. Mesh, chaos, node pools, per-call LUTs and integrity seals stay
 * rejected until their milestone; dynamic superops are emitted here.
 */

export interface RegisterEmitOptions {
  readonly runtimeFnName?: string;
  readonly maxCallDepth?: number;
  /** Selective `env` bridge; strict writes throw `Assignment to constant variable.` */
  readonly envBridge?: boolean;
  /** Runtime hooks contributed by enabled `FeaturePlugin`s, in pipeline order. */
  readonly hooks?: readonly RuntimeHooks[];
  /** Pre-remap logical opcode view; required when `program` is physical. */
  readonly analysis?: ProgramAnalysis;
  /** Per-engine ISA maps; required when `program` is physical. */
  readonly maps?: readonly EngineMaps[];
  readonly seed?: number;
  /** Packed function table; literal function objects are then omitted. */
  readonly packed?: PackedProgram;
  /** Key blinding for literal constants, or the packed decoder mode. */
  readonly stringBlinding?: StringBlindingMode;
  /** Chaos sidecars for engines with build plans (`M3.2b`). */
  readonly chaosPlans?: ReadonlyMap<number, unknown>;
  /** LRU resident-node cap for sealed mesh nodes. */
  readonly maxResidentNodes?: number;
  /** Integrity mismatch response (`passive` by default). */
  readonly tamper?: TamperPolicy;
  /** Seeded MBA variants for `ADD_I32`/`SUB_I32`/`BIT_XOR` (`V2-5a`). */
  readonly handlerMba?: boolean;
  /** Share decode across same-signature cold handler arms (`V2-5a`). */
  readonly mergedHandlers?: boolean;
  /** Lv.2 `new Function` handler synthesis (`V2-5a`, CSP opt-in). */
  readonly runtimeSynthesis?: boolean;
  /** Per-call string decode (`V2-5c`). Requires `stringBlinding`. */
  readonly perCall?: PerCallPolicy;
  /** Post-await cross-node handoff (`V2-5c`); needs async + mesh. */
  readonly asyncHops?: AsyncHopPolicy;
  /** Sync cooperative fiber interleaving (`V2-5c`); needs mesh. */
  readonly fiber?: FiberPolicy;
  /**
   * Emit a dispatch counter array and expose it as `entry.counters()`
   * (`V2-6b`). Used by bench; production builds leave this off.
   */
  readonly counters?: boolean;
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
const newExpr = (callee: JsExpr, args: readonly JsExpr[]): JsExpr => ({
  kind: 'new',
  callee,
  args,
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
const forInf = (body: readonly JsStmt[]): JsStmt => ({ kind: 'for_inf', body });
const forRange = (
  iter: SymId,
  init: JsExpr,
  test: JsExpr,
  step: JsExpr,
  body: readonly JsStmt[],
): JsStmt => ({ kind: 'for_range', iterSym: iter, init, test, step, body });
const tryStmt = (
  block: readonly JsStmt[],
  catchParam: SymId,
  catchBlock: readonly JsStmt[],
): JsStmt => ({ kind: 'try', block, catchParam, catchBlock });
const breakStmt: JsStmt = { kind: 'break' };
const increment = (sym: SymId): JsExpr => assign(id(sym), bin('+', id(sym), lit(1)));

function constExpr(value: unknown): JsExpr {
  if (value === undefined || value === null) return lit(value);
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return lit(value);
  }
  throw new TypeError(`register emitter: unsupported constant ${typeof value}`);
}

function buildRelease(
  hooks: readonly RuntimeHooks[],
  ctx: RuntimeBuildContext,
): { readonly sym: SymId; readonly stmt: JsStmt } | undefined {
  if (hooks.length === 0) return undefined;
  const built = buildReleaseFunction(hooks, ctx);
  if (built.stmt.kind !== 'decl') return undefined;
  const init = built.stmt.bindings[0]?.init;
  if (init === undefined || init.kind !== 'fn' || init.body.length === 0) return undefined;
  return built;
}

function blockArray(blocks: NonNullable<VmFunction['blocks']>): JsExpr {
  return array(blocks.map((block) => array([lit(block.id), lit(block.offset)])));
}

function handlerArray(handlers: NonNullable<VmFunction['handlers']>): JsExpr {
  return array(
    handlers.map((handler) => {
      const items = [
        lit(handler.tryStart),
        lit(handler.tryEnd),
        lit(handler.catchOffset),
        handler.catchSlot === null ? lit(-1) : lit(handler.catchSlot),
      ];
      if (handler.catchNode !== undefined) items.push(lit(handler.catchNode));
      return array(items);
    }),
  );
}

/** Raw codec helpers get a `$` namespace so the symbol arena cannot collide. */
const rawName = (name: string): string => `_$${name.slice(1)}`;

function namespaceRaw(lines: readonly string[]): string[] {
  return lines.map((line) =>
    line.replace(/(?<![\w$])_([A-Za-z][\w$]*)/g, (_match, ident: string) => `_$${ident}`),
  );
}

function rawGlobal(name: string): JsExpr {
  return { kind: 'global', name: rawName(name) };
}

const SYNTH_TARGETS: readonly Int32Op[] = ['ADD_I32', 'SUB_I32', 'BIT_XOR'];
const SYNTH_PROPS = ['a', 's', 'x'] as const;

function synthesisCallExpr(
  sy: JsExpr,
  op: Int32Op,
  lhs: JsExpr,
  rhs: JsExpr,
): JsExpr {
  const index = SYNTH_TARGETS.indexOf(op);
  return call(prop(sy, SYNTH_PROPS[index]!), [lhs, rhs]);
}

function shuffleInPlace<T>(values: T[], seed: number): void {
  const prng = createSeededPrng(seed);
  for (let index = values.length - 1; index > 0; index--) {
    const swap = prng.nextInt(index + 1);
    const value = values[index]!;
    values[index] = values[swap]!;
    values[swap] = value;
  }
}

function collectChaosEngineIds(program: VmProgram): ChaosEngineId[] {
  const ids = new Set<number>();
  for (const fn of program.functions) {
    for (const edge of fn.chaos ?? []) {
      for (const hop of edge.hops) ids.add(hop.engine);
    }
  }
  return [...ids].sort((left, right) => left - right) as ChaosEngineId[];
}

function fallbackEngineSets(
  program: VmProgram,
  used: ReadonlySet<number>,
): Map<number, Set<number>> {
  const sets = new Map<number, Set<number>>();
  for (const fn of program.functions) {
    if (fn.nodes !== undefined && fn.nodes.length > 0) {
      for (const node of fn.nodes) {
        const engine = node.engine ?? fn.engine ?? 0;
        sets.set(engine, new Set(used));
      }
    } else {
      sets.set(fn.engine ?? 0, new Set(used));
    }
  }
  return sets;
}

type ConstEmitter = (value: unknown) => JsExpr;

function nodeExpr(node: VmNodeCode, emitConst: ConstEmitter): JsExpr {
  const props: { key: string; value: JsExpr }[] = [
    {
      key: 'c',
      value: newExpr(global('Uint16Array'), [array(Array.from(node.code).map((word) => lit(word)))]),
    },
    { key: 'k', value: array(node.consts.map(emitConst)) },
  ];
  if (node.permutation !== undefined) {
    props.push({ key: 'y', value: array(node.permutation.map((slot) => lit(slot))) });
  }
  if (node.engine !== undefined) props.push({ key: 'e', value: lit(node.engine) });
  if (node.digest !== undefined) props.push({ key: 'd', value: lit(node.digest) });
  if (node.sealed === true) props.push({ key: 'l', value: lit(1) });
  if (node.blocks.length > 0) props.push({ key: 'b', value: blockArray(node.blocks) });
  if (node.handlers.length > 0) props.push({ key: 'h', value: handlerArray(node.handlers) });
  return object(props);
}

function functionExpr(entry: VmFunction, emitConst: ConstEmitter): JsExpr {
  const hasNodes = entry.nodes !== undefined && entry.nodes.length > 0;
  const props: { key: string; value: JsExpr }[] = hasNodes
    ? [
        { key: 's', value: lit(entry.slotCount) },
        { key: 'p', value: lit(entry.paramCount) },
      ]
    : [
        {
          key: 'c',
          value: newExpr(global('Uint16Array'), [array(Array.from(entry.code).map((word) => lit(word)))]),
        },
        { key: 'k', value: array(entry.consts.map(emitConst)) },
        { key: 's', value: lit(entry.slotCount) },
        { key: 'p', value: lit(entry.paramCount) },
      ];
  if (entry.capturedSlots.length > 0) {
    props.push({ key: 'u', value: array(entry.capturedSlots.map((slot) => lit(slot))) });
  }
  if (hasNodes) {
    props.push({ key: 'n', value: array(entry.nodes!.map((node) => nodeExpr(node, emitConst))) });
  } else {
    if (entry.blocks !== undefined && entry.blocks.length > 0) {
      props.push({ key: 'b', value: blockArray(entry.blocks) });
    }
    if (entry.handlers !== undefined && entry.handlers.length > 0) {
      props.push({ key: 'h', value: handlerArray(entry.handlers) });
    }
  }
  if (entry.chaos !== undefined && entry.chaos.length > 0) {
    props.push({
      key: 'x',
      value: array(
        entry.chaos.map((edge) =>
          array(
            edge.hops.map((hop) =>
              array([
                lit(hop.engine),
                lit(hop.ticket),
                newExpr(global('Uint8Array'), [
                  array(Array.from(hop.prog).map((byte) => lit(byte))),
                ]),
              ]),
            ),
          ),
        ),
      ),
    });
  }
  if (entry.isAsync === true) props.push({ key: 'a', value: lit(1) });
  if (entry.isArrow === true) props.push({ key: 'w', value: lit(1) });
  if (entry.engine !== undefined) props.push({ key: 'e', value: lit(entry.engine) });
  return object(props);
}

/** Emits the standalone runtime source for one compiled program. */
export function emitRegisterRuntime(
  program: VmProgram,
  options: RegisterEmitOptions = {},
): string {
  const physical = program.functions.some((fn) => fn.physical === true);
  if (physical && (options.analysis === undefined || options.maps === undefined)) {
    throw new RangeError(
      'emitRegisterRuntime requires analysis and maps for a program with physical opcodes',
    );
  }
  const used = options.analysis?.usedOpcodes ?? collectUsedOpcodes(program);
  const features = detectRuntimeFeatures(program, used);

  const seed = options.seed ?? 0;
  const hooks = options.hooks ?? [];
  const session = createRuntimeBuildSession({ seed: 0 });
  const arena = session.arena;
  const buildContext = session.context;
  const fresh = (): SymId => buildContext.freshSym();
  const fnName = options.runtimeFnName ?? '__vmify_run';
  const maxDepth = options.maxCallDepth ?? 12000;
  const mbaOptions: MbaOptions | undefined =
    options.handlerMba === true ? { enabled: true, seed } : undefined;
  const synthesis: SynthesisOptions | undefined =
    options.runtimeSynthesis === true && hasSynthesisTarget(used)
      ? { seed }
      : undefined;
  const mbaBase =
    mbaOptions === undefined
      ? buildContext.emitInt32Binary
      : wrapInt32Mba(buildContext.emitInt32Binary, seed);
  const perCall = options.perCall;
  if (perCall !== undefined && options.stringBlinding === undefined) {
    throw new RangeError('emitRegisterRuntime requires stringBlinding for perCall');
  }
  const hops =
    options.asyncHops !== undefined && features.hasAsync && features.hasMesh
      ? options.asyncHops
      : undefined;
  const fiber = options.fiber !== undefined && features.hasMesh ? options.fiber : undefined;
  const hopCounter = hops === undefined ? undefined : fresh();

  const P = fresh();
  const D = fresh();
  const mf = fresh();
  const dr = fresh();
  const sr = fresh();
  const ra = fresh();
  const sa = fresh();
  const blinded =
    options.packed === undefined && options.stringBlinding !== undefined
      ? {
          table: buildBlindedStringTable(program, seed),
          mode: options.stringBlinding,
        }
      : undefined;

  const preTableHelpers: readonly RuntimeHelperBuild[] =
    blinded === undefined || blinded.table.size === 0
      ? []
      : [buildBlindHelper(fresh, blinded.mode, perCall !== undefined)];
  const helperGroups: readonly RuntimeHelperBuild[] = [
    buildTdzHelper(fresh),
    buildClosureHelpers(fresh, { P, mf, dr, sa }),
    buildArgsHelpers(fresh),
    buildNumericHelpers(fresh),
    buildGlobalHelpers(fresh, { envBridge: options.envBridge === true }),
    buildHandlerHelpers(fresh, { mesh: features.hasMesh }),
    buildClassHelpers(fresh),
    buildMeshHelpers(fresh),
    ...(fiber === undefined ? [] : [buildFiberHelper(fresh, fiber)]),
    ...(synthesis === undefined
      ? []
      : [
          buildSynthesisHelper(fresh, {
            seed: synthesis.seed,
            expression: (op, left, right) => mbaBase(op, left, right),
            print: (expr) => printExpression(expr, arena),
            nameOf: (sym) => arena.nameOf(sym),
          }),
        ]),
  ];
  const helperMap = new Map<string, SymId>([
    ['_P', P],
    ['_D', D],
    ['_mf', mf],
    ['_dr', dr],
    ['_sr', sr],
    ['_ra', ra],
    ['_sa', sa],
  ]);
  for (const build of [...preTableHelpers, ...helperGroups]) {
    for (const [name, sym] of Object.entries(build.symbols)) {
      helperMap.set(name, sym);
    }
  }
  const release = buildRelease(hooks, buildContext);
  const rawPrelude: string[] =
    options.packed !== undefined
      ? namespaceRaw(
          emitUnpackDecoder(
            options.packed.compressed,
            features.hasChaos,
            features.hasNodePool,
            options.stringBlinding,
            perCall !== undefined,
          ),
        )
      : [];
  // `V2-7b`: one FNV-1a mix helper per bundle when any accumulator is present.
  const fnvNeeded =
    features.hasNodePool || features.hasIntegrity || perCall !== undefined;
  if (fnvNeeded) rawPrelude.unshift(...namespaceRaw(emitFnv1aMixHelper()));
  if (features.hasChaos) {
    rawPrelude.push(
      ...namespaceRaw(
        emitChaosSupport(collectChaosEngineIds(program), {
          seed,
          ...(options.chaosPlans === undefined ? {} : { plans: options.chaosPlans }),
        }),
      ),
    );
  }
  if (perCall !== undefined) {
    rawPrelude.push(...namespaceRaw(emitPerCallSupport(perCall, '_mx')));
  }
  const postPrelude: string[] = [];
  if (features.hasNodePool || features.hasIntegrity) {
    postPrelude.push(`  const ${rawName('_P')} = ${arena.nameOf(P)};`);
  }
  if (features.hasNodePool) {
    postPrelude.push(
      ...namespaceRaw(
        emitNodePoolSupport(options.maxResidentNodes ?? DEFAULT_MAX_RESIDENT_NODES, '_mx'),
      ),
    );
  }
  if (features.hasIntegrity) {
    postPrelude.push(
      ...namespaceRaw(emitIntegritySupport(features, options.tamper ?? 'passive', '_mx')),
    );
  }

  // `_mf` builds a frame from a function table entry.
  const mfId = fresh();
  const mfA = fresh();
  const mfRd = fresh();
  const mfTv = fresh();
  const mfCells = fresh();
  const mfCt = fresh();
  const mfHm = fresh();
  const mfCc = fresh();
  const mfFn = fresh();
  const mfSl = fresh();
  const mfCp = fresh();
  const mfI = fresh();
  const mfFrame = fresh();
  const mfNode = features.hasMesh ? fresh() : mfFn;
  const mfQ = features.hasPermutation ? fresh() : undefined;
  const mfCode = features.hasNodePool ? fresh() : undefined;
  const extraFrameProps = hooks.flatMap(
    (hook) => hook.extraFrameProperties?.(mfFn, mfId, buildContext) ?? [],
  );
  const nodeList = prop(id(mfFn), 'n');
  const slotIndex = (logical: JsExpr): JsExpr =>
    mfQ === undefined ? logical : cond(id(mfQ), index(id(mfQ), logical), logical);
  const mfBody: JsStmt[] = [
    decl(mfFn, index(id(P), id(mfId))),
    ...(features.hasIntegrity
      ? [
          ifStmt(
            bin(
              '&&',
              bin('!==', prop(id(mfFn), 'n'), un('void', lit(0))),
              bin('===', index(rawGlobal('_V'), id(mfId)), lit(0)),
            ),
            [expr(call(rawGlobal('_vf'), [id(mfId)]))],
          ),
        ]
      : []),
    ...(features.hasMesh
      ? [decl(mfNode, cond(nodeList, index(nodeList, lit(0)), id(mfFn)))]
      : []),
    ...(mfQ === undefined ? [] : [decl(mfQ, prop(id(mfNode), 'y'))]),
    ...(mfCode === undefined
      ? []
      : [
          decl(
            mfCode,
            cond(
              bin('!==', prop(id(mfFn), 'n'), un('void', lit(0))),
              call(rawGlobal('_na'), [id(mfId), lit(0)]),
              prop(id(mfNode), 'c'),
            ),
          ),
        ]),
    decl(mfSl, call(prop(newExpr(global('Array'), [prop(id(mfFn), 's')]), 'fill'), [
      un('void', lit(0)),
    ])),
    decl(mfCp, call(prop(global('Math'), 'min'), [prop(id(mfA), 'length'), prop(id(mfFn), 'p')])),
    forRange(
      mfI,
      lit(0),
      bin('<', id(mfI), id(mfCp)),
      increment(mfI),
      [expr(assign(index(id(mfSl), slotIndex(id(mfI))), index(id(mfA), id(mfI))))],
    ),
    ifStmt(bin('&&', id(mfCells), prop(id(mfFn), 'u')), [
      forRange(
        mfI,
        lit(0),
        bin('<', id(mfI), call(prop(global('Math'), 'min'), [prop(id(mfCells), 'length'), prop(prop(id(mfFn), 'u'), 'length')])),
        increment(mfI),
        [
          expr(assign(
            index(id(mfSl), slotIndex(index(prop(id(mfFn), 'u'), id(mfI)))),
            index(id(mfCells), id(mfI)),
          )),
        ],
      ),
    ]),
    decl(mfFrame, object([
      { key: 'fn', value: id(mfFn) },
      { key: 'sl', value: id(mfSl) },
      { key: 'pc', value: lit(0) },
      { key: 'c', value: mfCode === undefined ? prop(id(mfNode), 'c') : id(mfCode) },
      { key: 'k', value: prop(id(mfNode), 'k') },
      { key: 'rd', value: id(mfRd) },
      { key: 'tv', value: id(mfTv) },
      { key: 'a', value: id(mfA) },
      { key: 'ao', value: un('void', lit(0)) },
      { key: 'ct', value: id(mfCt) },
      { key: 'hm', value: id(mfHm) },
      { key: 'cc', value: bin('||', id(mfCc), lit(null)) },
      { key: 'sc', value: lit(false) },
      ...(features.hasMesh ? [{ key: 'nd', value: lit(0) }] : []),
      ...(features.hasEngines
        ? [{ key: 'en', value: bin('|', prop(id(mfNode), 'e'), lit(0)) }]
        : []),
      ...(features.hasNodePool ? [{ key: 'fid', value: id(mfId) }] : []),
      ...(hops === undefined
        ? []
        : [
            { key: 'aw', value: lit(0) },
            { key: 'hc', value: lit(0) },
            { key: 'vn', value: lit(1) },
          ]),
      ...(perCall === undefined
        ? []
        : [
            { key: 'pk', value: lit(0) },
            { key: 'pl', value: un('void', lit(0)) },
            { key: 'pn', value: lit(-1) },
            { key: 'ep', value: un('void', lit(0)) },
          ]),
      ...extraFrameProps,
    ])),
    ...(perCall === undefined
      ? []
      : [
          ifStmt(bin('===', prop(rawGlobal('_EP'), 'n'), lit(0)), [
            expr(assign(prop(rawGlobal('_EP'), 'i'), bin('+', prop(rawGlobal('_EP'), 'i'), lit(1)))),
            expr(assign(prop(rawGlobal('_EP'), 'q'), lit(0))),
            expr(assign(prop(prop(rawGlobal('_EP'), 'l'), 'length'), lit(0))),
          ]),
          expr(assign(prop(rawGlobal('_EP'), 'n'), bin('+', prop(rawGlobal('_EP'), 'n'), lit(1)))),
          expr(assign(prop(rawGlobal('_PS'), 'calls'), bin('+', prop(rawGlobal('_PS'), 'calls'), lit(1)))),
          expr(assign(prop(rawGlobal('_PS'), 'refCount'), prop(rawGlobal('_EP'), 'n'))),
          expr(assign(
            prop(id(mfFrame), 'pk'),
            call(rawGlobal('_km'), [
              rawGlobal('_EK'),
              prop(rawGlobal('_EP'), 'i'),
              id(mfId),
              prop(rawGlobal('_EP'), 'q'),
            ]),
          )),
          expr(assign(prop(rawGlobal('_EP'), 'q'), bin('+', prop(rawGlobal('_EP'), 'q'), lit(1)))),
          expr(assign(prop(id(mfFrame), 'ep'), rawGlobal('_EP'))),
        ]),
    ...buildFrameEnter(hooks, mfFrame, id(mfId), buildContext),
    ret(id(mfFrame)),
  ];

  // `_dr` is the threaded dispatcher.
  const drCtx = fresh();
  const drEx = fresh();
  const drPt = fresh();
  const drFs = fresh();
  const drEnter = fresh();
  const drFrame = fresh();
  const drCode = fresh();
  const drConsts = fresh();
  const drSlots = fresh();
  const drThis = fresh();
  const drPc = fresh();
  const drFiberLeft = fiber === undefined ? undefined : fresh();
  const drCounters = options.counters === true ? fresh() : undefined;
  const drError = fresh();
  const drBid = fresh();
  const drHandler = fresh();
  const drCatchNode = fresh();
  const drCatchNodeCode = fresh();
  const drCatchPrevious = fresh();
  const drCatchCode = fresh();
  const drCaller = fresh();
  const drThrown = fresh();
  const enterId = fresh();
  const enterA = fresh();
  const enterRd = fresh();
  const enterTv = fresh();
  const enterCells = fresh();
  const enterCt = fresh();
  const enterHm = fresh();
  const enterCc = fresh();
  const enterFrame = fresh();

  // Tree-shaking: only the helper groups an emitted arm (or the dispatcher's
  // catch path) actually names are printed. Names resolve through `helperMap`
  // so an arm can reference any helper without shifting symbols.
  const neededHelpers = new Set<string>(['_bi', '_ha']);
  const helper = (name: string): JsExpr => {
    const sym = helperMap.get(name);
    if (sym === undefined) {
      throw new RangeError(`register emitter: unknown runtime helper ${name}`);
    }
    neededHelpers.add(name);
    return id(sym);
  };
  const emitConst: ConstEmitter = (value) => {
    if (blinded !== undefined && typeof value === 'string') {
      const entry = blinded.table.get(value);
      if (entry !== undefined) {
        return call(helper('_bs'), [
          lit(base64Encode(maskedStringBytes(value, entry.maskSeed, blinded.mode))),
          lit(entry.maskSeed),
        ]);
      }
    }
    return constExpr(value);
  };
  const functionTable = options.packed === undefined
    ? program.functions.map((entry) => functionExpr(entry, emitConst))
    : [];
  const frameSymbols: FrameSymbols = {
    ctx: drCtx,
    exec: drEx,
    frames: drFs,
    frame: drFrame,
    slots: drSlots,
    code: drCode,
    consts: drConsts,
    pc: drPc,
    thisVal: drThis,
  };
  const readConstHook = composeReadConst(
    hooks,
    perCall === undefined
      ? buildContext.readConst
      : (frame, indexExpr) => call(rawGlobal('_ck'), [id(frame.frame), indexExpr]),
  );
  const nodeBeforeSwitch = (fromNode: JsExpr, toNode: JsExpr): readonly JsStmt[] =>
    hooks.flatMap(
      (hook) =>
        hook.onNodeBeforeSwitch?.(
          { frame: frameSymbols, fromNode, toNode },
          buildContext,
        ) ?? [],
    );
  const nodeAfterSwitch = (fromNode: JsExpr, toNode: JsExpr): readonly JsStmt[] =>
    hooks.flatMap(
      (hook) =>
        hook.onNodeAfterSwitch?.(
          { frame: frameSymbols, fromNode, toNode },
          buildContext,
        ) ?? [],
    );
  const armEnv: NativeArmEnvironment = {
    f: drFrame,
    c: drCode,
    k: drConsts,
    s: drSlots,
    tv: drThis,
    pc: drPc,
    fs: drFs,
    ctx: drCtx,
    ex: drEx,
    enter: drEnter,
    features,
    fresh,
    helper,
    readConst: (indexExpr) => readConstHook(frameSymbols, indexExpr),
    int32: composeInt32Binary(
      hooks,
      (op, lhs, rhs) => {
        if (synthesis !== undefined && SYNTH_TARGETS.includes(op)) {
          return synthesisCallExpr(helper('_sy'), op, lhs, rhs);
        }
        return mbaBase(op, lhs, rhs);
      },
      buildContext,
    ),
    ...(release === undefined ? {} : { release: release.sym }),
    ...(perCall === undefined ? {} : { perCall: true }),
    ...(hops === undefined
      ? {}
      : {
          hops: {
            budget: hops.budget,
            seed: hops.seed,
            allowPrelude: hops.allowPrelude === true,
          },
        }),
    ...(fiber === undefined
      ? {}
      : { fiber: { budget: fiber.budget, left: drFiberLeft! } }),
    nodeBeforeSwitch,
    nodeAfterSwitch,
  };
  const armBodies = new Map<number, readonly JsStmt[]>([
    ...buildNativeArmMap(armEnv),
    ...buildNativeSuperopArms(program.superops, used, armEnv),
  ]);
  const engineSets = features.hasEngines
    ? (options.analysis?.engineOpcodes ?? fallbackEngineSets(program, used))
    : undefined;
  const makeCases = (logical: ReadonlySet<number>, engine?: number): readonly { tests: readonly JsExpr[]; body: readonly JsStmt[] }[] => {
    const entries = [...armBodies.entries()].filter(([opcode]) => logical.has(opcode));
    if (options.maps !== undefined && engine !== undefined) {
      shuffleInPlace(entries, deriveSubSeed(seed, `arm-order:${String(engine)}`));
    }
    const labelOf = (opcode: number): number =>
      options.maps === undefined || engine === undefined
        ? opcode
        : (options.maps[engine]?.enc[opcode] ?? opcode);
    const cases: { tests: readonly JsExpr[]; body: readonly JsStmt[] }[] = [];
    const merged = new Set<number>();
    if (options.mergedHandlers === true && engine !== undefined && engine <= 2) {
      const groups = selectMergeGroups(
        entries.map(([opcode]) => opcode),
        deriveSubSeed(seed, `merge-engine:${String(engine)}`),
      );
      for (const group of groups) {
        cases.push({
          tests: group.map((opcode) => lit(labelOf(opcode))),
          body: [...buildMergedArm(group, armEnv, labelOf), breakStmt],
        });
        for (const opcode of group) merged.add(opcode);
      }
    }
    for (const [opcode, body] of entries) {
      if (merged.has(opcode)) continue;
      cases.push({ tests: [lit(labelOf(opcode))], body: [...body, breakStmt] });
    }
    return cases;
  };
  const includedHelpers = helperGroups.filter((build) =>
    Object.keys(build.symbols).some((name) => neededHelpers.has(name)),
  );
  const prelude = includedHelpers.flatMap((build) => build.stmts);

  const badOp = throwStmt(
    newExpr(global('RangeError'), [bin('+', lit('Bad op '), index(id(drCode), id(drPc)))]),
  );
  const switchStmt: JsStmt =
    engineSets === undefined
      ? {
          kind: 'switch',
          disc: index(id(drCode), id(drPc)),
          cases: makeCases(used),
          defaultBody: [badOp],
        }
      : {
          kind: 'switch',
          disc: bin('|', prop(id(drFrame), 'en'), lit(0)),
          cases: [...engineSets.keys()].sort((left, right) => left - right).map((engine) => ({
            tests: [lit(engine)],
            body: [
              {
                kind: 'switch',
                disc: index(id(drCode), id(drPc)),
                cases: makeCases(engineSets.get(engine) ?? used, engine),
                defaultBody: [badOp],
              },
              breakStmt,
            ],
          })),
          defaultBody: [
            throwStmt(
              newExpr(global('RangeError'), [
                bin('+', lit('Bad engine '), prop(id(drFrame), 'en')),
              ]),
            ),
          ],
        };

  const enterBody: JsStmt[] = [
    ifStmt(bin('>=', prop(id(drFs), 'length'), id(D)), [
      throwStmt(newExpr(global('RangeError'), [lit('Maximum call stack size exceeded')])),
    ]),
    decl(
      enterFrame,
      call(id(mf), [
        id(enterId),
        id(enterA),
        id(enterRd),
        id(enterTv),
        id(enterCells),
        id(enterCt),
        id(enterHm),
        id(enterCc),
      ]),
    ),
    expr(call(prop(id(drFs), 'push'), [id(enterFrame)])),
    ret(id(enterFrame)),
  ];

  const handlerFunction = prop(id(drFrame), 'fn');
  const handlerNode = prop(id(drFrame), 'nd');
  const handlerNodeList = prop(handlerFunction, 'n');
  const catchTransfer: JsStmt[] = features.hasMesh
    ? [
        ifStmt(bin('!==', index(id(drHandler), lit(4)), un('void', lit(0))), [
          decl(drCatchNode, index(id(drHandler), lit(4))),
          decl(drCatchNodeCode, index(handlerNodeList, id(drCatchNode))),
          decl(drCatchPrevious, handlerNode),
          ...nodeBeforeSwitch(id(drCatchPrevious), id(drCatchNode)),
          ...(features.needsSlotRemap
            ? [
                expr(assign(id(drSlots), call(helper('_mv'), [
                  id(drSlots),
                  prop(index(handlerNodeList, id(drCatchPrevious)), 'y'),
                  prop(id(drCatchNodeCode), 'y'),
                  prop(handlerFunction, 's'),
                ]))),
                expr(assign(prop(id(drFrame), 'sl'), id(drSlots))),
              ]
            : []),
          ...(features.hasNodePool
            ? [
                decl(
                  drCatchCode,
                  cond(
                    bin('!==', id(drCatchNode), id(drCatchPrevious)),
                    call(rawGlobal('_na'), [
                      prop(id(drFrame), 'fid'),
                      id(drCatchNode),
                    ]),
                    id(drCode),
                  ),
                ),
              ]
            : []),
          expr(assign(handlerNode, id(drCatchNode))),
          ...(features.hasEngines
            ? [
                expr(assign(
                  prop(id(drFrame), 'en'),
                  bin('|', prop(id(drCatchNodeCode), 'e'), lit(0)),
                )),
              ]
            : []),
          expr(assign(
            prop(id(drFrame), 'c'),
            features.hasNodePool
              ? id(drCatchCode)
              : prop(id(drCatchNodeCode), 'c'),
          )),
          expr(assign(prop(id(drFrame), 'k'), prop(id(drCatchNodeCode), 'k'))),
          expr(assign(
            id(drCode),
            features.hasNodePool
              ? id(drCatchCode)
              : prop(id(drCatchNodeCode), 'c'),
          )),
          expr(assign(id(drConsts), prop(id(drCatchNodeCode), 'k'))),
          ...(features.hasNodePool
            ? [
                ifStmt(
                  bin('!==', id(drCatchNode), id(drCatchPrevious)),
                  [
                    expr(call(rawGlobal('_nr'), [
                      prop(id(drFrame), 'fid'),
                      id(drCatchPrevious),
                    ])),
                  ],
                ),
              ]
            : []),
          ...nodeAfterSwitch(id(drCatchPrevious), id(drCatchNode)),
        ]),
      ]
    : [];
  const nodeArgs: readonly JsExpr[] = features.hasMesh
    ? [handlerFunction, handlerNode]
    : [handlerFunction];
  const handlerSearch: JsStmt[] = [
    decl(
      drBid,
      call(helper('_bi'), [...nodeArgs, id(drPc)]),
    ),
    decl(
      drHandler,
      cond(
        bin('===', id(drBid), un('void', lit(0))),
        un('void', lit(0)),
        call(helper('_ha'), [...nodeArgs, id(drBid)]),
      ),
    ),
    ifStmt(bin('!==', id(drHandler), un('void', lit(0))), [
      ...catchTransfer,
      ifStmt(bin('>=', index(id(drHandler), lit(3)), lit(0)), [
        expr(assign(index(id(drSlots), index(id(drHandler), lit(3))), id(drError))),
      ]),
      expr(assign(id(drPc), index(id(drHandler), lit(2)))),
      breakStmt,
    ]),
    ...(release === undefined
      ? []
      : [expr(call(id(release.sym), [id(drFrame)]))]),
    ...(perCall === undefined
      ? []
      : [expr(call(rawGlobal('_xl'), [id(drFrame)]))]),
    expr(call(prop(id(drFs), 'pop'), [])),
    ...(features.hasNodePool
      ? [expr(call(rawGlobal('_nr'), [prop(id(drFrame), 'fid'), prop(id(drFrame), 'nd')]))]
      : []),
    decl(drCaller, index(id(drFs), bin('-', prop(id(drFs), 'length'), lit(1)))),
    ifStmt(bin('===', id(drCaller), un('void', lit(0))), [throwStmt(id(drError))]),
    expr(assign(id(drFrame), id(drCaller))),
    expr(assign(id(drCode), prop(id(drCaller), 'c'))),
    expr(assign(id(drConsts), prop(id(drCaller), 'k'))),
    expr(assign(id(drSlots), prop(id(drCaller), 'sl'))),
    expr(assign(id(drThis), prop(id(drCaller), 'tv'))),
    expr(assign(id(drPc), cond(bin('>', prop(id(drCaller), 'pc'), lit(0)), bin('-', prop(id(drCaller), 'pc'), lit(1)), lit(0)))),
  ];

  const drBody: JsStmt[] = [
    decl(drFs, prop(id(drEx), 'fs')),
    decl(drEnter, fn(
      [enterId, enterA, enterRd, enterTv, enterCells, enterCt, enterHm, enterCc],
      enterBody,
    )),
    decl(drFrame, index(id(drFs), bin('-', prop(id(drFs), 'length'), lit(1))), 'let'),
    decl(drCode, prop(id(drFrame), 'c'), 'let'),
    decl(drConsts, prop(id(drFrame), 'k'), 'let'),
    decl(drSlots, prop(id(drFrame), 'sl'), 'let'),
    decl(drThis, prop(id(drFrame), 'tv'), 'let'),
    decl(drPc, prop(id(drFrame), 'pc'), 'let'),
    ...(drFiberLeft === undefined
      ? []
      : [decl(drFiberLeft, lit(fiber!.budget), 'let')]),
    forInf([
      tryStmt(
        [
          ifStmt(bin('!==', id(drPt), un('void', lit(0))), [
            decl(drThrown, prop(id(drPt), 'v')),
            expr(assign(id(drPt), un('void', lit(0)))),
            throwStmt(id(drThrown)),
          ]),
          forInf([
            ...(drFiberLeft === undefined
              ? []
              : [expr(assign(id(drFiberLeft), bin('-', id(drFiberLeft), lit(1))))]),
            ...(drCounters === undefined
              ? []
              : [
                  expr(
                    assign(
                      index(id(drCounters), index(id(drCode), id(drPc))),
                      bin(
                        '+',
                        index(id(drCounters), index(id(drCode), id(drPc))),
                        lit(1),
                      ),
                    ),
                  ),
                ]),
            switchStmt,
          ]),
        ],
        drError,
        [forInf(handlerSearch)],
      ),
    ]),
  ];

  // Async resume plumbing.
  const srCtx = fresh();
  const srR = fresh();
  const hr = fresh();
  const hrCtx = fresh();
  const hrR = fresh();
  const hrO = fresh();
  const hrE = fresh();
  const rel = fresh();
  const relFs = fresh();
  const relFrame = fresh();
  const lastEx = fresh();
  const raCtx = fresh();
  const raR = fresh();
  const raOk = fresh();
  const raV = fresh();
  const raO = fresh();
  const raE = fresh();
  const saCtx = fresh();
  const saEx = fresh();
  const saId = fresh();
  const saA = fresh();
  const saCells = fresh();
  const saTv = fresh();
  const saHm = fresh();
  const saRs = fresh();
  const saRj = fresh();
  const saP = fresh();
  const saA1 = fresh();
  const saA2 = fresh();
  const saCap = fresh();
  const saO = fresh();
  const saE = fresh();

  const raFrame = prop(id(raR), 'f');
  const raDr = (withValue: JsExpr | undefined): JsExpr => {
    const frameObject = object([
      { key: 'fs', value: prop(id(raR), 'fs') },
      { key: 'cap', value: prop(id(raR), 'cap') },
    ]);
    return withValue === undefined
      ? call(id(dr), [id(raCtx), frameObject])
      : call(id(dr), [id(raCtx), frameObject, object([{ key: 'v', value: withValue }])]);
  };

  const relBody: JsStmt[] = [
    whileStmt(bin('>', prop(id(relFs), 'length'), lit(0)), [
      decl(relFrame, call(prop(id(relFs), 'pop'), [])),
      ...(release === undefined
        ? []
        : [expr(call(id(release.sym), [id(relFrame)]))]),
      ...(perCall === undefined
        ? []
        : [expr(call(rawGlobal('_xl'), [id(relFrame)]))]),
      ...(features.hasNodePool
        ? [expr(call(rawGlobal('_nr'), [
            prop(id(relFrame), 'fid'),
            prop(id(relFrame), 'nd'),
          ]))]
        : []),
    ]),
  ];

  const needsRel =
    release !== undefined ||
    perCall !== undefined ||
    features.hasNodePool ||
    hops !== undefined;
  const srBody: JsStmt[] = [];  if (hops !== undefined) {
    const srH = fresh();
    srBody.push(ifStmt(prop(id(srR), 'hk'), [
      ...(hopCounter === undefined
        ? []
        : [expr(assign(id(hopCounter), bin('+', id(hopCounter), lit(1))))]),
      decl(
        srH,
        fn([], [ret(call(id(hr), [id(srCtx), id(srR)]))], true),
      ),
      ifStmt(
        bin(
          '&&',
          bin('===', prop(id(srR), 'mc'), lit(0)),
          bin('===', un('typeof', global('queueMicrotask')), lit('function')),
        ),
        [expr(call(global('queueMicrotask'), [id(srH)]))],
        [expr(call(prop(call(prop(global('Promise'), 'resolve'), []), 'then'), [id(srH)]))],
      ),
      ret(),
    ]));
  }
  srBody.push(
    expr(call(prop(call(prop(global('Promise'), 'resolve'), [prop(id(srR), 'pr')]), 'then'), [
      fn([raV], [ret(call(id(ra), [id(srCtx), id(srR), lit(true), id(raV)]))], true),
      fn([raE], [ret(call(id(ra), [id(srCtx), id(srR), lit(false), id(raE)]))], true),
    ])),
  );

  const hrBody: JsStmt[] = [
    ...(features.hasNodePool
      ? [
          ifStmt(
            bin(
              '!==',
              prop(prop(prop(id(hrR), 'f'), 'fn'), 'n'),
              un('void', lit(0)),
            ),
            [
              expr(assign(
                prop(prop(id(hrR), 'f'), 'c'),
                call(rawGlobal('_ne'), [
                  prop(prop(id(hrR), 'f'), 'fid'),
                  prop(prop(id(hrR), 'f'), 'nd'),
                ]),
              )),
            ],
          ),
        ]
      : []),
    tryStmt(
      [
        decl(hrO, call(id(dr), [
          id(hrCtx),
          object([
            { key: 'fs', value: prop(id(hrR), 'fs') },
            { key: 'cap', value: prop(id(hrR), 'cap') },
          ]),
        ])),
        ifStmt(bin('===', prop(id(hrO), 'k'), lit(2)), [
          expr(call(id(sr), [id(hrCtx), prop(id(hrO), 'r')])),
        ]),
      ],
      hrE,
      [
        expr(call(id(rel), [prop(id(hrR), 'fs')])),
        expr(call(prop(prop(id(hrR), 'cap'), 'rj'), [id(hrE)])),
      ],
    ),
  ];

  const raBody: JsStmt[] = [
    ...(features.hasNodePool
      ? [
          ifStmt(
            bin('!==', prop(prop(raFrame, 'fn'), 'n'), un('void', lit(0))),
            [
              expr(assign(
                prop(raFrame, 'c'),
                call(rawGlobal('_ne'), [prop(raFrame, 'fid'), prop(raFrame, 'nd')]),
              )),
            ],
          ),
        ]
      : []),
    ifStmt(id(raOk), [
      expr(assign(prop(raFrame, 'pc'), prop(id(raR), 'rp'))),
      expr(assign(index(prop(raFrame, 'sl'), prop(id(raR), 'dst')), id(raV))),
    ], [
      expr(assign(prop(raFrame, 'pc'), prop(id(raR), 'ap'))),
    ]),
    tryStmt(
      [
        decl(raO, cond(id(raOk), raDr(undefined), raDr(id(raV)))),
        ifStmt(bin('===', prop(id(raO), 'k'), lit(2)), [
          expr(call(id(sr), [id(raCtx), prop(id(raO), 'r')])),
        ]),
      ],
      raE,
      [
        ...(needsRel
          ? [expr(call(id(rel), [prop(id(raR), 'fs')]))]
          : []),
        expr(call(prop(prop(id(raR), 'cap'), 'rj'), [id(raE)])),
      ],
    ),
  ];

  const saBody: JsStmt[] = [
    decl(saRs, undefined, 'let'),
    decl(saRj, undefined, 'let'),
    decl(
      saP,
      newExpr(global('Promise'), [
        fn([saA1, saA2], [
          expr(assign(id(saRs), id(saA1))),
          expr(assign(id(saRj), id(saA2))),
        ]),
      ]),
    ),
    decl(saCap, object([
      { key: 'p', value: id(saP) },
      { key: 'rs', value: id(saRs) },
      { key: 'rj', value: id(saRj) },
    ])),
    ...(needsRel ? [decl(saEx, undefined, 'let')] : []),
    tryStmt(
      [
        ...(needsRel
          ? [
              expr(assign(
                id(saEx),
                object([
                  {
                    key: 'fs',
                    value: array([
                      call(id(mf), [
                        id(saId),
                        id(saA),
                        lit(-1),
                        id(saTv),
                        id(saCells),
                        un('void', lit(0)),
                        id(saHm),
                      ]),
                    ]),
                  },
                  { key: 'cap', value: id(saCap) },
                ]),
              )),
              ...(fiber === undefined
                ? []
                : [expr(assign(id(lastEx), id(saEx)))]),
              decl(saO, call(id(dr), [id(saCtx), id(saEx)])),
            ]
          : [
              decl(saO, call(id(dr), [
                id(saCtx),
                object([
                  {
                    key: 'fs',
                    value: array([
                      call(id(mf), [
                        id(saId),
                        id(saA),
                        lit(-1),
                        id(saTv),
                        id(saCells),
                        un('void', lit(0)),
                        id(saHm),
                      ]),
                    ]),
                  },
                  { key: 'cap', value: id(saCap) },
                ]),
              ])),
            ]),
        ifStmt(bin('===', prop(id(saO), 'k'), lit(2)), [
          expr(call(id(sr), [id(saCtx), prop(id(saO), 'r')])),
        ]),
      ],
      saE,
      [
        ...(needsRel
          ? [expr(call(id(rel), [prop(id(saEx), 'fs')]))]
          : []),
        expr(call(id(saRj), [id(saE)])),
      ],
    ),
    ret(id(saP)),
  ];

  // Entry point.
  const enId = fresh();
  const enA = fresh();
  const enTv = fresh();
  const enEnv = fresh();
  const enCtx = fresh();
  const enEx = fresh();
  const enArgs = fresh();
  const entryBody: JsStmt[] = [
    decl(enCtx, object([{ key: 'env', value: id(enEnv) }])),
    decl(enArgs, cond(id(enA), call(prop(global('Array'), 'from'), [id(enA)]), array([]))),
    ifStmt(prop(index(id(P), id(enId)), 'a'), [
      ret(call(id(sa), [id(enCtx), id(enId), id(enArgs), array([]), id(enTv), un('void', lit(0))])),
    ]),
    ...(fiber === undefined
      ? [
          ret(
            prop(
              call(id(dr), [
                id(enCtx),
                object([
                  {
                    key: 'fs',
                    value: array([
                      call(id(mf), [
                        id(enId),
                        id(enArgs),
                        lit(-1),
                        id(enTv),
                        array([]),
                        un('void', lit(0)),
                        un('void', lit(0)),
                      ]),
                    ]),
                  },
                  { key: 'cap', value: lit(null) },
                ]),
              ]),
              'v',
            ),
          ),
        ]
      : [
          decl(enEx, object([
            {
              key: 'fs',
              value: array([
                call(id(mf), [
                  id(enId),
                  id(enArgs),
                  lit(-1),
                  id(enTv),
                  array([]),
                  un('void', lit(0)),
                  un('void', lit(0)),
                ]),
              ]),
            },
            { key: 'cap', value: lit(null) },
          ])),
          expr(assign(id(lastEx), id(enEx))),
          ret(prop(call(id(dr), [id(enCtx), id(enEx)]), 'v')),
        ]),
  ];

  const topLevelInit = hooks.flatMap((hook) => hook.emitTopLevelInit?.(buildContext) ?? []);
  const entryArrow = fn([enId, enA, enTv, enEnv], entryBody, true);
  const entryStatements: JsStmt[] =
    synthesis === undefined &&
    perCall === undefined &&
    fiber === undefined &&
    drCounters === undefined &&
    hopCounter === undefined
      ? [ret(entryArrow)]
      : (() => {
          const entrySym = fresh();
          const statements: JsStmt[] = [decl(entrySym, entryArrow)];
          if (synthesis !== undefined) {
            statements.push(expr(assign(
              prop(id(entrySym), 'synthesisMode'),
              fn([], [ret(prop(helper('_sy'), 'm'))], true),
            )));
          }
          if (perCall !== undefined) {
            statements.push(expr(assign(
              prop(id(entrySym), 'perCallStats'),
              fn([], [
                ret(object([
                  { key: 'calls', value: prop(rawGlobal('_PS'), 'calls') },
                  { key: 'decodes', value: prop(rawGlobal('_PS'), 'decodes') },
                  { key: 'bytes', value: prop(rawGlobal('_PS'), 'bytes') },
                  { key: 'refCount', value: prop(rawGlobal('_EP'), 'n') },
                  { key: 'activeLuts', value: prop(prop(rawGlobal('_EP'), 'l'), 'length') },
                  { key: 'wipes', value: prop(rawGlobal('_PS'), 'wipes') },
                ])),
              ]),
            )));
          }
          if (fiber !== undefined) {
            const st = fresh();
            statements.push(expr(assign(
              prop(id(entrySym), 'fiberStats'),
              fn([], [
                decl(st, prop(id(lastEx), 'f')),
                ret(cond(
                  id(st),
                  object([
                    { key: 'business', value: prop(id(st), 'a') },
                    { key: 'maintenance', value: prop(id(st), 'm') },
                    { key: 'decoy', value: prop(id(st), 'd') },
                    { key: 'slices', value: prop(id(st), 'n') },
                  ]),
                  object([
                    { key: 'business', value: lit(0) },
                    { key: 'maintenance', value: lit(0) },
                    { key: 'decoy', value: lit(0) },
                    { key: 'slices', value: lit(0) },
                  ]),
                )),
              ]),
            )));
          }
          if (drCounters !== undefined) {
            statements.push(expr(assign(
              prop(id(entrySym), 'counters'),
              fn([], [ret(id(drCounters))], true),
            )));
          }
          if (hopCounter !== undefined) {
            statements.push(expr(assign(
              prop(id(entrySym), 'hopStats'),
              fn([], [ret(id(hopCounter))], true),
            )));
          }
          statements.push(ret(id(entrySym)));
          return statements;
        })();
  const supportStatements = hooks.flatMap(
    (hook) => hook.emitRuntimeSupport?.(buildContext) ?? [],
  );
  let outer: readonly JsStmt[] = [
    ...preTableHelpers.flatMap((build) => build.stmts),
    ...supportStatements,
    decl(
      P,
      options.packed === undefined
        ? array(functionTable)
        : call(rawGlobal('_u'), [lit(options.packed.payload), lit(options.packed.key)]),
    ),
    decl(D, lit(maxDepth)),
    ...(drCounters === undefined
      ? []
      : [decl(drCounters, newExpr(global('Uint32Array'), [lit(256)]))]),
    ...(hopCounter === undefined ? [] : [decl(hopCounter, lit(0), 'let')]),
    ...(fiber === undefined ? [] : [decl(lastEx, un('void', lit(0)), 'let')]),
    ...prelude,
    ...session.topStatements(),
    ...(release === undefined ? [] : [release.stmt]),
    ...topLevelInit,
    decl(mf, fn([mfId, mfA, mfRd, mfTv, mfCells, mfCt, mfHm, mfCc], mfBody)),
    decl(dr, fn([drCtx, drEx, drPt], drBody)),
    ...(needsRel ? [decl(rel, fn([relFs], relBody))] : []),
    decl(sr, fn([srCtx, srR], srBody)),
    ...(hops === undefined ? [] : [decl(hr, fn([hrCtx, hrR], hrBody))]),
    decl(ra, fn([raCtx, raR, raOk, raV], raBody)),
    decl(sa, fn([saCtx, saId, saA, saCells, saTv, saHm], saBody)),
    ...entryStatements,
  ];
  for (const hook of hooks) {
    if (hook.transformProgramAst !== undefined) {
      outer = hook.transformProgramAst(outer, buildContext);
    }
  }

  const programIndex = outer.findIndex(
    (stmt) => stmt.kind === 'decl' && stmt.bindings.some((binding) => binding.sym === P),
  );
  const beforeProgram =
    programIndex < 0 ? outer : outer.slice(0, programIndex + 1);
  const afterProgram = programIndex < 0 ? [] : outer.slice(programIndex + 1);
  const sections = [
    rawPrelude.join('\n'),
    printStatements(beforeProgram, arena, 1),
    postPrelude.join('\n'),
    printStatements(afterProgram, arena, 1),
  ].filter((section) => section.length > 0);
  const body = sections.join('\n');
  return `const ${fnName} = (() => {\n${body}\n})();`;
}
