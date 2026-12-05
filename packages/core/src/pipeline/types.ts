import type { NodeId, MeshFunctionGraph, MeshModuleGraph, RegionNode } from '../graph/types.js';
import type { DynamicSuperopSpec } from '../isa/dynamic-superops.js';
import type { ValidationIssue } from '../isa/validate.js';
import type { FrameSymbols, RuntimeBuildContext } from '../js-ast/context.js';
import type { JsExpr, JsStmt, SymId } from '../js-ast/nodes.js';
import type { VmProgram } from '../runtime/types.js';

/**
 * v2 pipeline contracts (`V2-3a`, `docs/IR.md` §4.20).
 *
 * These interfaces separate three concerns that used to leak into each other:
 * the frame ABI shared by every architecture, the per-architecture compiler,
 * and the feature plugins that transform the graph or the artifact. The
 * emitter-facing members are optional so the register compiler can land before
 * the JsAst emitter (`V2-3b`) without stubs that would silently do nothing.
 */

/** Outer frame contract every architecture has to honour. */
export interface FrameAbi {
  readonly slots: SymId;
  readonly cells: SymId;
  readonly env: SymId;
}

export interface NodeSwitchSymbols {
  readonly frame: FrameSymbols;
  readonly fromNode: JsExpr;
  readonly toNode: JsExpr;
  /** The cold path may lease a Tier 2 slot; the hot path stays Tier 1 (`V2-8e`). */
  readonly allowTier2?: boolean;
}

/** Emits one constant from the literal function table (`V2-8f`). */
export type ConstEmitter = (value: unknown) => JsExpr;

/** Emitter shape passed to runtime-start hooks (`V2-8f`). */
export interface RuntimeStartInfo {
  /** True when the emitter builds a literal function table (no packed payload). */
  readonly literal: boolean;
  /** Program table symbol `P` (`V2-8f`). */
  readonly program: SymId;
  /** Palette chars the emitter hands to packed records (`V2-8c`). */
  readonly palette?: string;
  /** Rolling Fetch is active for this emission (`V2-8c`). */
  readonly rolling?: boolean;
}

/** Symbols available while the frame factory resolves a new frame (`V2-8f`). */
export interface FrameInitSymbols {
  readonly fn: SymId;
  readonly fnId: JsExpr;
  readonly node: SymId;
  /** Program table `P` (`V2-8f`). */
  readonly program: SymId;
}

/** Node-pool reader symbols shared by the frame factory and the dispatcher (`V2-8f`). */
export interface NodePoolSymbols {
  readonly na: SymId;
  readonly nr: SymId;
  readonly ne: SymId;
}

/** Dispatcher locals that change during a cross-node catch transfer (`V2-8f`). */
export interface CatchTransferSymbols extends NodeSwitchSymbols {
  readonly code: SymId;
  readonly consts: SymId;
}

/**
 * Dispatcher symbols a feature kernel receives once, before the frame factory
 * and dispatcher are assembled (`V2-8f`).
 *
 * The kernel exposes only stable identifiers and feature probes. Everything
 * feature-specific belongs to the plugin contribution, so the emitter never
 * has to know `fiber`, `hops` or their frame fields.
 */
export interface DispatcherKernel {
  readonly mesh: boolean;
  readonly async: boolean;
  readonly seed: number;
  readonly program: SymId;
  readonly run: SymId;
  readonly resume: SymId;
  readonly frameFactory: SymId;
  fresh(hint?: string): SymId;
}

/** Frame symbols offered after the object literal is built (`V2-8f`). */
export interface KernelFrameSymbols {
  readonly frame: SymId;
  readonly node: SymId;
}

/** Node-switch symbols with the helper graph the arms share (`V2-8f`). */
export interface KernelNodeSwitchSymbols extends NodeSwitchSymbols {
  readonly allowTier2: boolean;
  readonly splitDispatch: boolean;
  readonly hasHandlers: boolean;
  helper(name: string): JsExpr;
}

/** Post-switch scheduler symbols; `toPc` is the resumed target (`V2-8f`). */
export interface KernelSchedulerSymbols extends KernelNodeSwitchSymbols {
  readonly toPc: JsExpr;
  fresh(hint?: string): SymId;
}

/** Symbols available when the shared arm builder emits `AWAIT` (`V2-8f`). */
export interface KernelAwaitSymbols {
  readonly frame: SymId;
}

/** Reserved slots for the async resume trampoline (`V2-8f`). */
export interface KernelResumeSupportSymbols {
  readonly hop: SymId;
  readonly context: SymId;
  readonly state: SymId;
  readonly result: SymId;
  readonly error: SymId;
}

/** Symbols available to the resume trampoline (`V2-8f`). */
export interface KernelResumeSymbols {
  readonly context: SymId;
  readonly state: SymId;
  readonly promise: JsExpr;
  readonly microtask: JsExpr;
  readonly resume: KernelResumeSupportSymbols;
  fresh(hint?: string): SymId;
}

/** Late dispatcher symbols for feature support functions (`V2-8f`). */
export interface KernelRuntimeSymbols {
  readonly releaseAll?: SymId;
  readonly nodePool?: NodePoolSymbols;
  readonly resume: KernelResumeSupportSymbols;
}

/** Input to the synchronous entry wrapper (`V2-8f`). */
export interface KernelEntryExecutionSymbols {
  readonly context: SymId;
  /** Standard `{ fs, cap }` object literal for one root frame. */
  readonly execution: JsExpr;
  readonly run: SymId;
  /** Entry-local slot the wrapper may use to materialise the execution object. */
  readonly scratch: SymId;
  /** Top-level slot shared with `onAsyncStart` and the entry decorator. */
  readonly continuation: SymId;
}

export interface KernelEntryExecution {
  readonly statements: readonly JsStmt[];
  /** Complete expression the emitter returns, usually `run(ctx, ex).v`. */
  readonly call: JsExpr;
}

/** Symbols available once an async entry frame exists (`V2-8f`). */
export interface KernelAsyncStartSymbols {
  readonly execution: SymId;
  readonly frames: JsExpr;
  /** The same top-level slot the synchronous entry wrapper uses. */
  readonly continuation: SymId;
}

/** Shared arm-builder instrumentation supplied by one kernel (`V2-8e`). */
export interface ArmInstrumentationSymbols {
  readonly frame: SymId;
  readonly slots: SymId;
  fresh(hint?: string): SymId;
}

export interface ArmInstrumentation {
  readonly leaseBarrier?: () => readonly JsStmt[];
  readonly readSlot?: (index: JsExpr) => JsExpr;
  readonly writeSlot?: (index: JsExpr, value: JsExpr) => JsStmt;
}

/**
 * The single contribution a vertical kernel makes to the dispatcher
 * (`V2-8f`). Hooks receive only the symbols they need; the emitter stays a
 * kernel loop and never branches on a feature name.
 */
export interface KernelContribution {
  /** Force the core release-all helper even when no other plugin needs it. */
  readonly requiresReleaseAll?: boolean;
  /** Packed payload flags the feature adds (`V2-8f`). */
  packedFeatures?(): { readonly quiescent?: boolean };
  /** Top-level `let` declarations the kernel reads across calls. */
  topLevelDeclarations?(): readonly JsStmt[];
  /** Dispatcher-local declarations rebuilt on every `run` call. */
  onDispatcherStart?(): readonly JsStmt[];
  /** Per-instruction bookkeeping before handlers run. */
  onInstruction?(): readonly JsStmt[];
  /** Slice-boundary result handling; `result` is the raw arm value. */
  onSliceResult?(result: JsExpr, execution: SymId): readonly JsStmt[];
  /** Statements after the frame object literal is built. */
  onFrameBuilt?(syms: KernelFrameSymbols, ctx: RuntimeBuildContext): readonly JsStmt[];
  /** Per-frame lease restore inside release-all and catch unwind. */
  releaseFrame?(frame: SymId, ctx: RuntimeBuildContext): readonly JsStmt[];
  /** Instrument the shared arm builder (`V2-8e`). */
  armInstrumentation?(syms: ArmInstrumentationSymbols): ArmInstrumentation | undefined;
  /** Extra node-switch statements with helper access. */
  onNodeBeforeSwitch?(
    syms: KernelNodeSwitchSymbols,
    ctx: RuntimeBuildContext,
  ): readonly JsStmt[];
  onNodeAfterSwitch?(
    syms: KernelNodeSwitchSymbols,
    ctx: RuntimeBuildContext,
  ): readonly JsStmt[];
  /** Statements appended after a mesh node switch, before the next arm (`V2-8f`). */
  onNodeScheduler?(
    syms: KernelSchedulerSymbols,
    ctx: RuntimeBuildContext,
  ): readonly JsStmt[];
  /** Statements emitted by the shared arm builder for `AWAIT` (`V2-8f`). */
  onAwait?(syms: KernelAwaitSymbols, ctx: RuntimeBuildContext): readonly JsStmt[];
  /** Support functions emitted next to the resume trampoline (`V2-8f`). */
  runtimeSupport?(
    syms: KernelRuntimeSymbols,
    ctx: RuntimeBuildContext,
  ): readonly JsStmt[];
  /** Statements prepended to the resume trampoline (`V2-8f`). */
  onResume?(syms: KernelResumeSymbols, ctx: RuntimeBuildContext): readonly JsStmt[];
  /** Wrap the synchronous entry execution (`V2-8f`). */
  wrapEntryExecution?(
    syms: KernelEntryExecutionSymbols,
    ctx: RuntimeBuildContext,
  ): KernelEntryExecution | undefined;
  /** Statements after an async entry frame is built (`V2-8f`). */
  onAsyncStart?(
    syms: KernelAsyncStartSymbols,
    ctx: RuntimeBuildContext,
  ): readonly JsStmt[];
}

export interface CompileContext {
  readonly module: MeshModuleGraph;
  readonly seed: number;
  subSeed(namespace: string): number;
}

export interface CompiledBlock {
  readonly id: number;
  readonly offset: number;
}

export interface CompiledNode<TPayload = unknown> {
  readonly nodeId: NodeId;
  readonly archId: string;
  readonly fnId: number;
  readonly blocks: readonly CompiledBlock[];
  readonly usedOpcodes: ReadonlySet<number>;
  readonly payload: TPayload;
}

export interface ArchDispatchGroup<TPayload = unknown> {
  readonly archId: string;
  readonly entryNode: number;
  readonly nodes: readonly CompiledNode<TPayload>[];
}

export interface BundleArtifact {
  readonly nodes: readonly CompiledNode<unknown>[];
  readonly superops: readonly DynamicSuperopSpec[];
  readonly metadata: ReadonlyMap<string, unknown>;
  /** Full program view for artifact plugins that rewrite node tables. */
  readonly program?: VmProgram;
}

/** Minimal writer the artifact codec exposes to architecture plugins. */
export interface ByteWriter {
  u8(value: number): void;
  u16(value: number): void;
  u32(value: number): void;
  bytes(value: Uint8Array): void;
}

/** Symbols of the wire reader every payload reader receives. */
export interface WireReaderSymbols {
  readonly readU8: SymId;
  readonly readU16: SymId;
  readonly readU32: SymId;
  readonly readBytes: SymId;
}

/**
 * Physical slot access pair. `V2-8g` lets the Red-Team harness observe the
 * hot-tier reads and writes the runtime would otherwise perform inline.
 */
export interface SlotAccess {
  read(at: JsExpr): JsExpr;
  write(at: JsExpr, value: JsExpr): JsStmt;
}

/**
 * Runtime hooks every feature plugin may contribute. Only the core lifecycle
 * splices `fs.pop()`; a plugin returns cleanup for the single frame it is given
 * (`V2-0` contract).
 */
export interface RuntimeHooks {
  emitTopLevelInit?(ctx: RuntimeBuildContext): readonly JsStmt[];
  /** Support code that must exist before the program table is built (`V2-7c`). */
  emitRuntimeSupport?(ctx: RuntimeBuildContext): readonly JsStmt[];
  /**
   * Legacy engine-body escape hatch (`V2-7c-2b-6`). The text is namespaced and
   * emitted before the program table; only performance-tuned engine arms use it.
   */
  emitRawRuntimeSupport?(ctx: RuntimeBuildContext): readonly string[];
  wrapConstRead?(
    next: (f: FrameSymbols, idx: JsExpr) => JsExpr,
  ): (f: FrameSymbols, idx: JsExpr) => JsExpr;
  /**
   * Wrap physical hot-tier slot access (`V2-8g`). Absent leaves the emitted
   * runtime byte-identical, so only benchmark trace builds opt in.
   */
  wrapSlotAccess?(next: SlotAccess): SlotAccess;
  wrapInt32Binary?(
    next: (
      op: 'ADD_I32' | 'SUB_I32' | 'BIT_XOR',
      lhs: JsExpr,
      rhs: JsExpr,
    ) => JsExpr,
  ): (
    op: 'ADD_I32' | 'SUB_I32' | 'BIT_XOR',
    lhs: JsExpr,
    rhs: JsExpr,
    ctx: RuntimeBuildContext,
  ) => JsExpr;
  /** Wrap literal constant emission before the function table is built (`V2-8f`). */
  wrapConstEmit?(next: ConstEmitter): ConstEmitter;
  /** Register helpers before the frame factory and function table are built (`V2-8f`). */
  onRuntimeStart?(ctx: RuntimeBuildContext, info: RuntimeStartInfo): void;
  /** Install a dispatcher kernel that owns a full runtime feature (`V2-8f`). */
  installKernel?(kernel: DispatcherKernel, ctx: RuntimeBuildContext): KernelContribution | undefined;
  /** Packed-table features the emitter honours before reading the payload (`V2-8f`). */
  packedFeatures?(): { readonly perCall?: boolean; readonly quiescent?: boolean };
  /** Decorate the returned entry function after it is built (`V2-8f`). */
  decorateEntry?(entrySym: SymId, ctx: RuntimeBuildContext): readonly JsStmt[];
  /** Validate a freshly resolved function entry before its frame is built (`V2-8f`). */
  onFrameValidate?(syms: FrameInitSymbols, ctx: RuntimeBuildContext): readonly JsStmt[];
  /** Allocate frame-factory locals before the frame body is assembled (`V2-8f`). */
  prepareFrame?(ctx: RuntimeBuildContext): { readonly code?: SymId } | undefined;
  /** Resolve the initial node code for a sealed node pool (`V2-8f`). */
  resolveFrameCode?(
    syms: FrameInitSymbols,
    ctx: RuntimeBuildContext,
  ):
    | {
        readonly sym: SymId;
        readonly statements: readonly JsStmt[];
        readonly symbols?: NodePoolSymbols;
      }
    | undefined;
  /** Rewrite dispatcher locals during a cross-node catch transfer (`V2-8f`). */
  onCatchTransfer?(syms: CatchTransferSymbols, ctx: RuntimeBuildContext): readonly JsStmt[];
  extraFrameProperties?(
    fnSym: SymId,
    entryNodeSym: SymId,
    ctx: RuntimeBuildContext,
  ): readonly { readonly key: string; readonly value: JsExpr }[];
  onFrameEnter?(frameSym: SymId, fnIdExpr: JsExpr, ctx: RuntimeBuildContext): readonly JsStmt[];
  /** Called exactly once per frame on RET, unwind and async cancellation. */
  onFrameRelease?(frameSym: SymId, ctx: RuntimeBuildContext): readonly JsStmt[];
  onNodeBeforeSwitch?(transition: NodeSwitchSymbols, ctx: RuntimeBuildContext): readonly JsStmt[];
  onNodeAfterSwitch?(transition: NodeSwitchSymbols, ctx: RuntimeBuildContext): readonly JsStmt[];
  transformProgramAst?(stmts: readonly JsStmt[], ctx: RuntimeBuildContext): readonly JsStmt[];
}

export interface FeaturePlugin<TOptions = void> {
  readonly id: string;
  readonly requires?: readonly string[];
  readonly runAfter?: readonly string[];

  validateOptions?(options: TOptions, enabledPlugins: ReadonlySet<string>): void;
  transformGraph?(
    graph: MeshModuleGraph,
    options: TOptions,
    ctx: CompileContext,
  ): MeshModuleGraph;
  transformArtifact?(
    artifact: BundleArtifact,
    options: TOptions,
    ctx: CompileContext,
  ): BundleArtifact;
  createRuntimeHooks?(options: TOptions, artifact: BundleArtifact): RuntimeHooks;
}

/**
 * One architecture's slice of a bundle. The emitter members are populated in
 * `V2-3b`; keeping them optional makes the absence explicit instead of
 * returning placeholder AST.
 */
export interface VmArchitecturePlugin<TPayload = unknown> {
  readonly archId: string;
  supports(node: RegionNode, fn: MeshFunctionGraph): boolean;
  compileNode(
    node: RegionNode,
    fn: MeshFunctionGraph,
    module: MeshModuleGraph,
    ctx: CompileContext,
  ): CompiledNode<TPayload>;
  validateNode(node: CompiledNode<TPayload>, fn: MeshFunctionGraph): readonly ValidationIssue[];
  serializePayload?(payload: TPayload, writer: ByteWriter): void;
  emitPayloadReader?(reader: WireReaderSymbols, ctx: RuntimeBuildContext): JsExpr;
  emitDispatcher?(
    group: ArchDispatchGroup<TPayload>,
    syms: FrameSymbols,
    ctx: RuntimeBuildContext,
  ): JsStmt;
}
