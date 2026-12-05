import { deriveSubSeed } from '../../mutation/seed.js';
import { createSeededPrng } from '../../mutation/prng.js';
import { base64Encode } from '../../pack/base64.js';
import {
  buildBlindedStringTable,
  createStringPalette,
  maskedPaletteStringBytes,
  maskedStringBytes,
  type StringBlindingMode,
} from '../../pack/blind.js';
import type { PackedProgram } from '../../pack/index.js';
import type { EngineMaps } from '../../isa/maps.js';
import { definitionOf } from '../../isa/spec.js';
import {
  buildDispatcher,
  planDispatchSlices,
  selectDispatcherTopology,
  type DispatcherTopology,
} from './dispatcher.js';
import type { ProgramAnalysis } from '../../runtime/analysis.js';
import { collectChaosEngineIds, emitChaosSupport } from '../../runtime/codegen/chaos.js';
import { unpackHelper } from '../../runtime/codegen/unpack.js';
import {
  hasSynthesisTarget,
  type SynthesisOptions,
} from '../../runtime/codegen/synthesis.js';
import { analyzeProgramFeatures, type ProgramFeatures } from '../../runtime/analysis.js';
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
  buildConstRecordHelper,
  buildFiberHelper,
  buildGlobalHelpers,
  buildHandlerHelpers,
  buildIntegrityHelper,
  buildKeyChainHelper,
  buildMeshHelpers,
  buildNumericHelpers,
  buildNodePoolHelper,
  buildPerCallHelper,
  buildPoisonHelper,
  buildSynthesisHelper,
  buildTdzHelper,
  HELPER_IMUL32,
  HELPER_LEASE,
  type RuntimeHelperBuild,
} from '../../codec/runtime-helpers.js';
import {
  createRuntimeBuildSession,
  type FrameSymbols,
  type HelperStage,
  type RuntimeBuildContext,
  type RuntimeHelperGroupDef,
} from '../../js-ast/context.js';
import { js } from '../../js-ast/builders.js';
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
import { wrapInt32Mba, type Int32Op, type MbaOptions } from './mba.js';
import { buildMergedArm, selectMergeGroups } from './merge.js';
import { applyOperandOffsets } from './operand-words.js';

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
  /** Palette chars for packed `TAG_PALETTE_STRING` records (`V2-8c`). */
  readonly palette?: string;
  /** Chaos sidecars for engines with build plans (`M3.2b`). */
  readonly chaosPlans?: ReadonlyMap<number, unknown>;
  /** LRU resident-node cap for sealed mesh nodes. */
  readonly maxResidentNodes?: number;
  /** Replace hookable built-ins on the security core (`V2-8a`). */
  readonly zeroIntrinsicCore?: boolean;
  /** Capture JS semantic intrinsics through `uncurryThis` (`V2-8a`). */
  readonly captureIntrinsics?: boolean;
  /** Per-engine dispatcher shape (`V2-8a`). */
  readonly dispatcherTopology?: 'flat' | 'polymorphic';
  /** Split the dispatcher into one node-slice loop per engine (`V2-8b-3b`). */
  readonly nodeSlices?: boolean;
  /** Engines that own a hot node; they keep the flat switch (`V2-8b-3b`). */
  readonly hotEngines?: readonly number[];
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
  /** Two-tier reversible fiber decoys (`V2-8e`); needs mesh and fiber. */
  readonly reversibleFiberDecoys?: boolean;
  /**
   * Emit a dispatch counter array and expose it as `entry.counters()`
   * (`V2-6b`). Used by bench; production builds leave this off.
   */
  readonly counters?: boolean;
}

const {
  id,
  global,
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
  exprStmt,
  ret,
  throwStmt,
  ifStmt,
  whileStmt,
  forInf,
  forRange,
  tryStmt,
} = js;
const expr = exprStmt;
const fn = (
  params: readonly SymId[],
  body: readonly JsStmt[],
  isArrow = false,
): JsExpr => js.fn(params, body, isArrow ? { isArrow: true } : undefined);
const decl = (
  sym: SymId,
  init: JsExpr | undefined,
  declKind: 'const' | 'let' = 'const',
): JsStmt => (declKind === 'let' ? js.letDecl(sym, init) : js.constDecl(sym, init));
const breakStmt: JsStmt = js.breakStmt();
const increment = js.inc;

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

interface EmittedHelperGroup {
  readonly def: RuntimeHelperGroupDef;
  readonly exports: readonly string[];
}

function helperGroupFrom(
  id: string,
  stage: HelperStage,
  exports: readonly string[],
  build: (ctx: RuntimeBuildContext) => RuntimeHelperBuild,
): EmittedHelperGroup {
  return {
    def: {
      id,
      stage,
      build(ctx) {
        const built = build(ctx);
        return { exports: built.symbols, stmts: built.stmts };
      },
    },
    exports,
  };
}

function withFresh(
  build: (fresh: (hint?: string) => SymId) => RuntimeHelperBuild,
): (ctx: RuntimeBuildContext) => RuntimeHelperBuild {
  return (ctx) => build((hint) => ctx.freshSym(hint));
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

function nodeExpr(
  node: VmNodeCode,
  emitConst: ConstEmitter,
  omitDigest: boolean,
): JsExpr {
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
  if (node.quiescentSlots !== undefined) {
    props.push({ key: 'q', value: array(node.quiescentSlots.map((slot) => lit(slot))) });
  }
  if (node.engine !== undefined) props.push({ key: 'e', value: lit(node.engine) });
  if (node.digest !== undefined && !omitDigest) {
    props.push({ key: 'd', value: lit(node.digest) });
  }
  if (node.sealed === true) props.push({ key: 'l', value: lit(1) });
  if (node.rolling === true) props.push({ key: 'r', value: lit(1) });
  if (node.blocks.length > 0) props.push({ key: 'b', value: blockArray(node.blocks) });
  if (node.handlers.length > 0) props.push({ key: 'h', value: handlerArray(node.handlers) });
  return object(props);
}

function functionExpr(
  entry: VmFunction,
  emitConst: ConstEmitter,
  omitDigest: boolean,
): JsExpr {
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
    props.push({
      key: 'n',
      value: array(entry.nodes!.map((node) => nodeExpr(node, emitConst, omitDigest))),
    });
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
                ...(hop.key === undefined ? [] : [lit(hop.key)]),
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
  if (entry.rootKey !== undefined) props.push({ key: 'rk', value: lit(entry.rootKey) });
  if (entry.expectedHash !== undefined && !omitDigest) {
    props.push({ key: 'eh', value: lit(entry.expectedHash) });
  }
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
  const features = analyzeProgramFeatures(program, used);
  const rollingEngines = new Set<number>();
  for (const fn of program.functions) {
    for (const node of fn.nodes ?? []) {
      if (node.rolling === true) rollingEngines.add(node.engine ?? fn.engine ?? 0);
    }
  }

  const seed = options.seed ?? 0;
  const hooks = options.hooks ?? [];
  const session = createRuntimeBuildSession({
    seed: deriveSubSeed(seed, 'js-ast'),
    zeroIntrinsicCore: options.zeroIntrinsicCore === true,
  });
  const arena = session.arena;
  const buildContext = session.context;
  const imulSym =
    features.hasRolling || options.zeroIntrinsicCore === true
      ? buildContext.useHelper(HELPER_IMUL32)
      : undefined;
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
  const omitDigest = options.tamper === 'degrade';
  const recordConst = options.palette !== undefined;
  const overlayRecords = recordConst && perCall === undefined;
  const hops =
    options.asyncHops !== undefined && features.hasAsync && features.hasMesh
      ? options.asyncHops
      : undefined;
  const fiber = options.fiber !== undefined && features.hasMesh ? options.fiber : undefined;
  const reversibleDecoys =
    options.reversibleFiberDecoys === true && features.hasMesh && fiber !== undefined;
  const lease = reversibleDecoys ? buildContext.useHelperGroup(HELPER_LEASE) : undefined;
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
      ? (() => {
          const table = buildBlindedStringTable(program, seed);
          return {
            table,
            mode: options.stringBlinding!,
            palette:
              options.zeroIntrinsicCore === true
                ? createStringPalette(table.keys())
                : undefined,
          };
        })()
      : undefined;

  const keyChainGroup =
    features.hasRolling || omitDigest
      ? helperGroupFrom('key-chain', 'runtime', ['_kf'], (ctx) =>
          buildKeyChainHelper(ctx, {
            P,
            ...(features.hasRolling ? { rolling: true } : {}),
          }),
        )
      : undefined;
  const poisonGroup =
    keyChainGroup === undefined
      ? undefined
      : helperGroupFrom('poison', 'runtime', ['_hf'], (ctx) =>
          buildPoisonHelper(ctx, { P, keyChain: keyChainGroup.def }),
        );
  const constRecordGroup = overlayRecords
    ? helperGroupFrom('const-record', 'runtime', ['_rc'], (ctx) =>
        buildConstRecordHelper(ctx, options.palette!),
      )
    : undefined;

  const helperGroups: EmittedHelperGroup[] = [
    ...(blinded === undefined || blinded.table.size === 0
      ? []
      : [
          helperGroupFrom(
            'blind',
            'pre-table',
            ['_bs'],
            (ctx) =>
              buildBlindHelper(
                ctx,
                blinded.mode,
                perCall !== undefined,
                blinded.palette?.chars,
                recordConst,
              ),
          ),
        ]),
    helperGroupFrom('tdz', 'runtime', ['_T'], withFresh((buildFresh) =>
      buildTdzHelper(buildFresh, options.zeroIntrinsicCore === true),
    )),
    helperGroupFrom(
      'closure',
      'runtime',
      ['_M', '_gm', '_cc'],
      withFresh((buildFresh) => buildClosureHelpers(buildFresh, { P, mf, dr, sa })),
    ),
    helperGroupFrom('args', 'runtime', ['_ca', '_cp', '_ar', '_or'], withFresh(buildArgsHelpers)),
    helperGroupFrom('numeric', 'runtime', ['_tp', '_tn', '_sn'], withFresh(buildNumericHelpers)),
    helperGroupFrom(
      'global',
      'runtime',
      ['_has', '_lg', '_sg', '_tg'],
      (ctx) =>
        buildGlobalHelpers(
          (hint) => ctx.freshSym(hint),
          {
            envBridge: options.envBridge === true,
            zeroIntrinsicCore: options.zeroIntrinsicCore === true,
            captureIntrinsics: options.captureIntrinsics === true,
          },
          (path) => ctx.captureMethod(path),
        ),
    ),
    helperGroupFrom(
      'handler',
      'runtime',
      ['_bi', '_ha'],
      withFresh((buildFresh) => buildHandlerHelpers(buildFresh, { mesh: features.hasMesh })),
    ),
    helperGroupFrom('class', 'runtime', ['_VC', '_Cls', '_ic', '_sb'], withFresh(buildClassHelpers)),
    helperGroupFrom('mesh', 'runtime', ['_mv'], withFresh(buildMeshHelpers)),
    ...(fiber === undefined
      ? []
      : [
          helperGroupFrom('fiber', 'runtime', ['_fs'], (ctx) =>
            buildFiberHelper(ctx, fiber),
          ),
        ]),
    ...(synthesis === undefined
      ? []
      : [
          helperGroupFrom(
            'synthesis',
            'runtime',
            ['_sy'],
            withFresh((buildFresh) =>
              buildSynthesisHelper(buildFresh, {
                seed: synthesis.seed,
                expression: (op, left, right) => mbaBase(op, left, right),
                print: (expr) => printExpression(expr, arena),
                nameOf: (sym) => arena.nameOf(sym),
              }),
            ),
          ),
        ]),
    ...(perCall === undefined
      ? []
      : [
          helperGroupFrom(
            'per-call',
            'runtime',
            ['_EK', '_PS', '_EP', '_km', '_rv', '_ck', '_xl'],
            (ctx) =>
              buildPerCallHelper(ctx, perCall, options.palette ?? blinded?.palette?.chars),
          ),
        ]),
    ...(keyChainGroup === undefined ? [] : [keyChainGroup]),
    ...(poisonGroup === undefined ? [] : [poisonGroup]),
    ...(constRecordGroup === undefined ? [] : [constRecordGroup]),
    ...(features.hasNodePool
      ? [
          helperGroupFrom(
            'node-pool',
            'runtime',
            ['_na', '_nr', '_ne'],
            (ctx) =>
              buildNodePoolHelper(ctx, {
                maxResidentNodes: options.maxResidentNodes ?? DEFAULT_MAX_RESIDENT_NODES,
                P,
                ...(features.hasRolling ? { rolling: true } : {}),
                ...(omitDigest ? { computeKeys: true } : {}),
                ...(keyChainGroup === undefined ? {} : { keyChain: keyChainGroup.def }),
              }),
          ),
        ]
      : []),
    ...(features.hasIntegrity
      ? [
          helperGroupFrom(
            'integrity',
            'runtime',
            ['_V', '_vf'],
            (ctx) =>
              buildIntegrityHelper(ctx, {
                hasChaos: features.hasChaos,
                tamper: options.tamper ?? 'passive',
                P,
                ...(features.hasRolling ? { rolling: true } : {}),
                ...(poisonGroup === undefined ? {} : { poison: poisonGroup.def }),
              }),
          ),
        ]
      : []),
  ];
  const baseSymbols = new Map<string, SymId>([
    ['_P', P],
    ['_D', D],
    ['_mf', mf],
    ['_dr', dr],
    ['_sr', sr],
    ['_ra', ra],
    ['_sa', sa],
  ]);
  const exportOwner = new Map<string, RuntimeHelperGroupDef>();
  for (const group of helperGroups) {
    for (const name of group.exports) {
      if (baseSymbols.has(name) || exportOwner.has(name)) {
        throw new RangeError(`register emitter: duplicate runtime helper ${name}`);
      }
      exportOwner.set(name, group.def);
    }
  }
  const blindGroup = helperGroups.find((group) => group.def.id === 'blind');
  if (blindGroup !== undefined) buildContext.useHelperGroup(blindGroup.def);
  // Helpers are built on first reference, so unused groups never reach the
  // bundle and their symbols never shift the arena.
  const helper = (name: string): JsExpr => {
    const base = baseSymbols.get(name);
    if (base !== undefined) return id(base);
    const owner = exportOwner.get(name);
    if (owner === undefined) {
      throw new RangeError(`register emitter: unknown runtime helper ${name}`);
    }
    const exports = buildContext.useHelperGroup(owner);
    const sym = exports[name];
    if (sym === undefined) {
      throw new RangeError(`register emitter: helper group ${owner.id} has no export ${name}`);
    }
    return id(sym);
  };
  const release = buildRelease(hooks, buildContext);
  const unpack =
    options.packed === undefined
      ? undefined
      : buildContext.useHelper(
          unpackHelper({
            compressed: options.packed.compressed,
            zeroIntrinsicCore: options.zeroIntrinsicCore === true,
            captureIntrinsics: options.captureIntrinsics === true,
            chaos: features.hasChaos,
            nodePool: features.hasNodePool,
            ...(options.stringBlinding === undefined
              ? {}
              : { stringBlinding: options.stringBlinding }),
            ...(perCall === undefined ? {} : { perCall: true }),
            ...(options.palette === undefined ? {} : { palette: options.palette }),
            ...(features.hasRolling ? { rolling: true } : {}),
            ...(reversibleDecoys ? { quiescent: true } : {}),
          }),
        );
  const rawPrelude: string[] = hooks.flatMap(
    (hook) => hook.emitRawRuntimeSupport?.(buildContext) ?? [],
  );
  if (rawPrelude.length === 0 && features.hasChaos) {
    // Direct emitter callers that do not pass pipeline hooks keep the support.
    rawPrelude.push(
      ...emitChaosSupport(collectChaosEngineIds(program), {
        seed,
        ...(options.chaosPlans === undefined ? {} : { plans: options.chaosPlans }),
        ...(features.hasRolling ? { withKey: true } : {}),
        ...(imulSym === undefined ? {} : { imul: session.arena.nameOf(imulSym) }),
      }),
    );
  }
  const postPrelude: string[] = [];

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
              bin('===', index(helper('_V'), id(mfId)), lit(0)),
            ),
            [expr(call(helper('_vf'), [id(mfId)]))],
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
              call(helper('_na'), [id(mfId), lit(0)]),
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
      ...(reversibleDecoys
        ? [
            { key: 'ms', value: lit(-1) },
            { key: 'mm', value: lit(0) },
            { key: 'mp', value: lit(-1) },
            { key: 'mq', value: lit(-1) },
          ]
        : []),
      ...(features.hasMesh ? [{ key: 'nd', value: lit(0) }] : []),
      ...(features.hasRolling
        ? [
            {
              key: 'dk',
              value: bin(
                '|',
                bin(
                  '^',
                  call(helper('_hf'), [id(mfId)]),
                  prop(id(mfFn), 'rk'),
                ),
                lit(0),
              ),
            },
            { key: 'r', value: bin('|', prop(id(mfNode), 'r'), lit(0)) },
          ]
        : []),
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
          ifStmt(bin('===', prop(helper('_EP'), 'n'), lit(0)), [
            expr(assign(prop(helper('_EP'), 'i'), bin('+', prop(helper('_EP'), 'i'), lit(1)))),
            expr(assign(prop(helper('_EP'), 'q'), lit(0))),
            expr(assign(prop(prop(helper('_EP'), 'l'), 'length'), lit(0))),
          ]),
          expr(assign(prop(helper('_EP'), 'n'), bin('+', prop(helper('_EP'), 'n'), lit(1)))),
          expr(assign(prop(helper('_PS'), 'calls'), bin('+', prop(helper('_PS'), 'calls'), lit(1)))),
          expr(assign(prop(helper('_PS'), 'refCount'), prop(helper('_EP'), 'n'))),
          expr(assign(
            prop(id(mfFrame), 'pk'),
            call(helper('_km'), [
              helper('_EK'),
              prop(helper('_EP'), 'i'),
              features.hasRolling
                ? bin('^', call(helper('_hf'), [id(mfId)]), id(mfId))
                : id(mfId),
              prop(helper('_EP'), 'q'),
            ]),
          )),
          expr(assign(prop(helper('_EP'), 'q'), bin('+', prop(helper('_EP'), 'q'), lit(1)))),
          expr(assign(prop(id(mfFrame), 'ep'), helper('_EP'))),
        ]),
    ...buildFrameEnter(hooks, mfFrame, id(mfId), buildContext),
    ...(lease === undefined || !features.hasMesh
      ? []
      : [expr(call(id(lease.le), [id(mfFrame), id(mfNode), lit(0)]))]),
    ret(id(mfFrame)),
  ];

  const engineSets = features.hasEngines
    ? (options.analysis?.engineOpcodes ?? fallbackEngineSets(program, used))
    : undefined;
  const hotEngineSet: ReadonlySet<number> = new Set(options.hotEngines ?? []);
  const slicePlan = planDispatchSlices(
    engineSets?.keys() ?? [],
    options.nodeSlices === true,
  );
  const sliced = slicePlan.sliced;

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
  const drSliceResult = sliced ? fresh() : undefined;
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

  const emitConst: ConstEmitter = (value) => {
    if (blinded !== undefined && typeof value === 'string') {
      const entry = blinded.table.get(value);
      if (entry !== undefined) {
        const masked =
          blinded.palette === undefined
            ? maskedStringBytes(value, entry.maskSeed, blinded.mode)
            : maskedPaletteStringBytes(value, entry.maskSeed, blinded.palette);
        return call(helper('_bs'), [
          lit(base64Encode(masked)),
          lit(entry.maskSeed),
        ]);
      }
    }
    return constExpr(value);
  };
  const functionTable = options.packed === undefined
    ? program.functions.map((entry) => functionExpr(entry, emitConst, omitDigest))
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
      ? overlayRecords
        ? (frame, indexExpr) => call(helper('_rc'), [id(frame.frame), indexExpr])
        : buildContext.readConst
      : (frame, indexExpr) => call(helper('_ck'), [id(frame.frame), indexExpr]),
  );
  const nodeBeforeSwitch = (fromNode: JsExpr, toNode: JsExpr): readonly JsStmt[] => [
    ...(lease === undefined
      ? []
      : [expr(call(id(lease.fl), [id(drFrame)]))]),
    ...hooks.flatMap(
      (hook) =>
        hook.onNodeBeforeSwitch?.(
          { frame: frameSymbols, fromNode, toNode },
          buildContext,
        ) ?? [],
    ),
  ];
  const nodeAfterSwitchFor = (allowTier2: boolean) =>
    (fromNode: JsExpr, toNode: JsExpr): readonly JsStmt[] => {
      const switched = hooks.flatMap(
        (hook) =>
          hook.onNodeAfterSwitch?.(
            { frame: frameSymbols, fromNode, toNode },
            buildContext,
          ) ?? [],
      );
      if (lease === undefined) return switched;
      const node = index(prop(prop(id(drFrame), 'fn'), 'n'), toNode);
      return [
        ...switched,
        expr(call(id(lease.le), [id(drFrame), node, lit(allowTier2 ? 1 : 0)])),
      ];
    };
  const hotNodeAfterSwitch = nodeAfterSwitchFor(false);
  const coldNodeAfterSwitch = nodeAfterSwitchFor(true);
  const nodeAfterSwitch = coldNodeAfterSwitch;
  const rollingOpExpr = (): JsExpr => {
    const plain = index(id(drCode), id(drPc));
    if (imulSym === undefined) return plain;
    const mask = bin(
      '>>>',
      call(id(imulSym), [
        bin(
          '^',
          prop(id(drFrame), 'dk'),
          call(id(imulSym), [id(drPc), lit(0x9e37)]),
        ),
        lit(-2048144789),
      ]),
      lit(24),
    );
    return cond(
      prop(id(drFrame), 'r'),
      bin('&', bin('^', plain, mask), lit(255)),
      plain,
    );
  };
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
    imul32: (lhs, rhs) =>
      imulSym === undefined
        ? call(prop(global('Math'), 'imul'), [lhs, rhs])
        : call(id(imulSym), [lhs, rhs]),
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
    ...(sliced ? { splitDispatch: true } : {}),
    nodeBeforeSwitch,
    nodeAfterSwitch,
  };
  const leaseBarrier = reversibleDecoys && lease !== undefined
    ? (): readonly JsStmt[] => [expr(call(id(lease.fl), [id(drFrame)]))]
    : undefined;
  const decoyRead = lease === undefined
    ? undefined
    : (at: JsExpr): JsExpr =>
        cond(
          bin('===', at, prop(id(drFrame), 'ms')),
          bin('|', bin('^', index(id(drSlots), at), prop(id(drFrame), 'mm')), lit(0)),
          index(id(drSlots), at),
        );
  const decoyWrite = lease === undefined
    ? undefined
    : (at: JsExpr, value: JsExpr): JsStmt => {
        const t = fresh();
        const leaseSlot = prop(id(drFrame), 'ms');
        return {
          kind: 'block',
          stmts: [
            decl(t, value, 'let'),
            ifStmt(bin('===', at, leaseSlot), [
              ifStmt(call(id(lease.i32), [id(t)]), [
                expr(assign(
                  index(id(drSlots), at),
                  bin('|', bin('^', id(t), prop(id(drFrame), 'mm')), lit(0)),
                )),
              ], [
                expr(assign(leaseSlot, lit(-1))),
                expr(assign(prop(id(drFrame), 'mm'), lit(0))),
                expr(assign(index(id(drSlots), at), id(t))),
              ]),
            ], [
              expr(assign(index(id(drSlots), at), id(t))),
            ]),
          ],
        };
      };
  const hotArmEnv: NativeArmEnvironment = leaseBarrier === undefined
    ? armEnv
    : { ...armEnv, leaseBarrier, nodeAfterSwitch: hotNodeAfterSwitch };
  const coldArmEnv: NativeArmEnvironment = decoyRead === undefined || decoyWrite === undefined
    ? hotArmEnv
    : { ...hotArmEnv, readSlot: decoyRead, writeSlot: decoyWrite, nodeAfterSwitch: coldNodeAfterSwitch };
  // Operand permutation is engine independent (`V2-8b-1`), so one table entry
  // decides the physical word slot for every opcode.
  const operandPerm = options.maps?.[0]?.operandPerm;
  const permutes = operandPerm !== undefined && operandPerm.some((slots) => slots.length > 0);
  const rewrite = (body: readonly JsStmt[], opcode: number): readonly JsStmt[] => {
    if (!permutes) return body;
    const perm = operandPerm?.[opcode];
    return applyOperandOffsets(body, armEnv.c, armEnv.pc, (word) => {
      const slot = perm?.[word - 1];
      return slot === undefined ? word : 1 + slot;
    });
  };
  const hotArms: (readonly [number, readonly JsStmt[]])[] = [
    ...buildNativeArmMap(hotArmEnv),
    ...buildNativeSuperopArms(program.superops, used, hotArmEnv),
  ];
  const coldArms: (readonly [number, readonly JsStmt[]])[] =
    coldArmEnv === hotArmEnv
      ? hotArms
      : [
          ...buildNativeArmMap(coldArmEnv),
          ...buildNativeSuperopArms(program.superops, used, coldArmEnv),
        ];
  const hotArmBodies = new Map<number, readonly JsStmt[]>(
    hotArms.map(([opcode, body]): [number, readonly JsStmt[]] => [opcode, rewrite(body, opcode)]),
  );
  const coldArmBodies =
    coldArms === hotArms
      ? hotArmBodies
      : new Map<number, readonly JsStmt[]>(
          coldArms.map(([opcode, body]): [number, readonly JsStmt[]] => [
            opcode,
            rewrite(body, opcode),
          ]),
        );
  const makeCases = (
    logical: ReadonlySet<number>,
    engine?: number,
  ): readonly {
    tests: readonly JsExpr[];
    body: readonly JsStmt[];
    tableEligible?: boolean;
  }[] => {
    const useHot = engine !== undefined && hotEngineSet.has(engine);
    const armBodies = useHot ? hotArmBodies : coldArmBodies;
    const armBase = useHot ? hotArmEnv : coldArmEnv;
    const entries = [...armBodies.entries()].filter(([opcode]) => logical.has(opcode));
    if (options.maps !== undefined && engine !== undefined) {
      shuffleInPlace(entries, deriveSubSeed(seed, `arm-order:${String(engine)}`));
    }
    const labelOf = (opcode: number): number =>
      options.maps === undefined || engine === undefined
        ? opcode
        : (options.maps[engine]?.enc[opcode] ?? opcode);
    const cases: {
      tests: readonly JsExpr[];
      body: readonly JsStmt[];
      tableEligible?: boolean;
    }[] = [];
    const merged = new Set<number>();
    if (options.mergedHandlers === true && engine !== undefined && engine <= 2) {
      const mergeEnv =
        rollingEngines.has(engine) ? { ...armBase, op: rawDiscExpr() } : armBase;
      const groups = selectMergeGroups(
        entries.map(([opcode]) => opcode),
        deriveSubSeed(seed, `merge-engine:${String(engine)}`),
      );
      for (const group of groups) {
        cases.push({
          tests: group.map((opcode) => lit(labelOf(opcode))),
          body: [
            ...rewrite(buildMergedArm(group, mergeEnv, labelOf), group[0]!),
            breakStmt,
          ],
        });
        for (const opcode of group) merged.add(opcode);
      }
    }
    for (const [opcode, body] of entries) {
      if (merged.has(opcode)) continue;
      cases.push({
        tests: [lit(labelOf(opcode))],
        body: [...body, breakStmt],
        tableEligible: definitionOf(opcode)?.flow === 'next',
      });
    }
    return cases;
  };

  const badOp = throwStmt(
    newExpr(global('RangeError'), [bin('+', lit('Bad op '), index(id(drCode), id(drPc)))]),
  );
  const polymorphic = options.dispatcherTopology === 'polymorphic';
  const topologyFor = (engine: number | undefined): DispatcherTopology =>
    selectDispatcherTopology(engine, {
      polymorphic,
      hotEngines: hotEngineSet,
      seed,
    });
  const dispatchHoisted: JsStmt[] = [];
  const rawDiscExpr = (): JsExpr => rollingOpExpr();
  const discExpr = (engine?: number): JsExpr =>
    engine !== undefined && !rollingEngines.has(engine)
      ? index(id(drCode), id(drPc))
      : rawDiscExpr();
  const buildDispatch = (
    logical: ReadonlySet<number>,
    engine: number | undefined,
    disc: JsExpr,
  ): JsStmt => {
    const topology = topologyFor(engine);
    const scratch = topology === 'flat-switch' ? undefined : fresh();
    const table = topology === 'next-table-hybrid' ? fresh() : undefined;
    const handler = topology === 'next-table-hybrid' ? fresh() : undefined;
    const built = buildDispatcher({
      disc,
      cases: makeCases(logical, engine),
      defaultBody: [badOp],
      topology,
      ...(scratch === undefined ? {} : { scratch }),
      ...(table === undefined ? {} : { table }),
      ...(handler === undefined ? {} : { handler }),
    });
    dispatchHoisted.push(...built.hoisted);
    return built.statement;
  };
  const badEngine = throwStmt(
    newExpr(global('RangeError'), [
      bin('+', lit('Bad engine '), prop(id(drFrame), 'en')),
    ]),
  );
  const switchStmt: JsStmt | undefined =
    sliced
      ? undefined
      : engineSets === undefined
        ? buildDispatch(used, undefined, discExpr())
        : {
            kind: 'switch',
            disc: bin('|', prop(id(drFrame), 'en'), lit(0)),
            cases: [...engineSets.keys()].sort((left, right) => left - right).map((engine) => ({
              tests: [lit(engine)],
              body: [
                buildDispatch(
                  engineSets.get(engine) ?? used,
                  engine,
                  discExpr(engine),
                ),
                breakStmt,
              ],
            })),
            defaultBody: [badEngine],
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
                    call(helper('_na'), [
                      prop(id(drFrame), 'fid'),
                      id(drCatchNode),
                    ]),
                    id(drCode),
                  ),
                ),
              ]
            : []),
          expr(assign(handlerNode, id(drCatchNode))),
          ...(features.hasRolling
            ? [
                expr(assign(
                  prop(id(drFrame), 'r'),
                  bin('|', prop(id(drCatchNodeCode), 'r'), lit(0)),
                )),
              ]
            : []),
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
                    expr(call(helper('_nr'), [
                      prop(id(drFrame), 'fid'),
                      id(drCatchPrevious),
                    ])),
                  ],
                ),
              ]
            : []),
          ...hotNodeAfterSwitch(id(drCatchPrevious), id(drCatchNode)),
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
      ...(lease === undefined
        ? []
        : [expr(call(id(lease.fl), [id(drFrame)]))]),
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
      : [expr(call(helper('_xl'), [id(drFrame)]))]),
    expr(call(prop(id(drFs), 'pop'), [])),
    ...(features.hasNodePool
      ? [expr(call(helper('_nr'), [prop(id(drFrame), 'fid'), prop(id(drFrame), 'nd')]))]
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

  const pendingThrow: JsStmt[] = [
    ifStmt(bin('!==', id(drPt), un('void', lit(0))), [
      decl(drThrown, prop(id(drPt), 'v')),
      expr(assign(id(drPt), un('void', lit(0)))),
      throwStmt(id(drThrown)),
    ]),
  ];
  const countInstruction: JsStmt[] =
    drCounters === undefined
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
        ];
  const sliceDecls: JsStmt[] = [];
  const sliceCases: {
    tests: readonly JsExpr[];
    body: readonly JsStmt[];
  }[] = [];
  if (sliced && engineSets !== undefined && drSliceResult !== undefined) {
    for (const engine of slicePlan.engines) {
      const slice = fresh();
      sliceDecls.push(
        decl(
          slice,
          fn([], [
            forInf([
              ifStmt(
                bin(
                  '!==',
                  bin('|', prop(id(drFrame), 'en'), lit(0)),
                  lit(engine),
                ),
                [ret(lit(1))],
              ),
              ...(drFiberLeft === undefined
                ? []
                : [expr(assign(id(drFiberLeft), bin('-', id(drFiberLeft), lit(1))))]),
              ...countInstruction,
              buildDispatch(
                engineSets.get(engine) ?? used,
                engine,
                discExpr(engine),
              ),
            ]),
          ]),
        ),
      );
      sliceCases.push({
        tests: [lit(engine)],
        body: [
          expr(assign(id(drSliceResult), call(id(slice), []))),
          breakStmt,
        ],
      });
    }
  }
  const legacyLoop: JsStmt | undefined =
    switchStmt === undefined
      ? undefined
      : forInf([
          tryStmt(
            [
              ...pendingThrow,
              forInf([
                ...(drFiberLeft === undefined
                  ? []
                  : [expr(assign(id(drFiberLeft), bin('-', id(drFiberLeft), lit(1))))]),
                ...countInstruction,
                switchStmt,
              ]),
            ],
            drError,
            [forInf(handlerSearch)],
          ),
        ]);
  const slicedLoop: JsStmt =
    drSliceResult === undefined
      ? (legacyLoop as JsStmt)
      : forInf([
          tryStmt(
            [
              ...pendingThrow,
              {
                kind: 'switch',
                disc: bin('|', prop(id(drFrame), 'en'), lit(0)),
                cases: sliceCases,
                defaultBody: [badEngine],
              },
              ...(drFiberLeft === undefined
                ? [ifStmt(bin('!==', id(drSliceResult), lit(1)), [ret(id(drSliceResult))])]
                : [
                    ifStmt(
                      bin('===', id(drSliceResult), lit(2)),
                      [
                        expr(assign(
                          id(drFiberLeft),
                          call(helper('_fs'), [
                            id(drEx),
                            bin('-', lit(fiber!.budget), id(drFiberLeft)),
                          ]),
                        )),
                      ],
                      [
                        ifStmt(
                          bin('!==', id(drSliceResult), lit(1)),
                          [ret(id(drSliceResult))],
                        ),
                      ],
                    ),
                  ]),
            ],
            drError,
            [forInf(handlerSearch)],
          ),
        ]);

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
    ...dispatchHoisted,
    ...(drSliceResult === undefined
      ? []
      : [decl(drSliceResult, undefined, 'let'), ...sliceDecls]),
    sliced ? slicedLoop : (legacyLoop as JsStmt),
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
      ...(lease === undefined
        ? []
        : [expr(call(id(lease.fl), [id(relFrame)]))]),
      ...(release === undefined
        ? []
        : [expr(call(id(release.sym), [id(relFrame)]))]),
      ...(perCall === undefined
        ? []
        : [expr(call(helper('_xl'), [id(relFrame)]))]),
      ...(features.hasNodePool
        ? [expr(call(helper('_nr'), [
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
  const captureSemantic =
    options.zeroIntrinsicCore === true && options.captureIntrinsics === true;
  const queueMicrotaskSym = captureSemantic
    ? buildContext.captureIntrinsic(['queueMicrotask'])
    : undefined;
  const promiseRef: JsExpr =
    captureSemantic && features.hasAsync
      ? { kind: 'id', sym: buildContext.captureIntrinsic(['Promise']) }
      : global('Promise');
  const microtaskRef: JsExpr = queueMicrotaskSym === undefined
    ? global('queueMicrotask')
    : id(queueMicrotaskSym);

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
          bin('===', un('typeof', microtaskRef), lit('function')),
        ),
        [expr(call(microtaskRef, [id(srH)]))],
        [expr(call(prop(call(prop(promiseRef, 'resolve'), []), 'then'), [id(srH)]))],
      ),
      ret(),
    ]));
  }
  srBody.push(
    expr(call(prop(call(prop(promiseRef, 'resolve'), [prop(id(srR), 'pr')]), 'then'), [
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
                call(helper('_ne'), [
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
                call(helper('_ne'), [prop(raFrame, 'fid'), prop(raFrame, 'nd')]),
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
                  { key: 'calls', value: prop(helper('_PS'), 'calls') },
                  { key: 'decodes', value: prop(helper('_PS'), 'decodes') },
                  { key: 'bytes', value: prop(helper('_PS'), 'bytes') },
                  { key: 'refCount', value: prop(helper('_EP'), 'n') },
                  { key: 'activeLuts', value: prop(prop(helper('_EP'), 'l'), 'length') },
                  { key: 'wipes', value: prop(helper('_PS'), 'wipes') },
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
    ...session.topStatements('pre-table'),
    ...supportStatements,
    decl(
      P,
      options.packed === undefined
        ? array(functionTable)
        : call(id(unpack as SymId), [lit(options.packed.payload), lit(options.packed.key)]),
    ),
    decl(D, lit(maxDepth)),
    ...(drCounters === undefined
      ? []
      : [decl(drCounters, newExpr(global('Uint32Array'), [lit(256)]))]),
    ...(hopCounter === undefined ? [] : [decl(hopCounter, lit(0), 'let')]),
    ...(fiber === undefined ? [] : [decl(lastEx, un('void', lit(0)), 'let')]),
    ...session.topStatements('runtime'),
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
