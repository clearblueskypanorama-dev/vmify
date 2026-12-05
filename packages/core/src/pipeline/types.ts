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
  wrapInt32Binary?(
    next: (
      op: 'ADD_I32' | 'SUB_I32' | 'BIT_XOR',
      lhs: JsExpr,
      rhs: JsExpr,
      ctx: RuntimeBuildContext,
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
  /** Packed-table features the emitter honours before reading the payload (`V2-8f`). */
  packedFeatures?(): { readonly perCall?: boolean };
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
