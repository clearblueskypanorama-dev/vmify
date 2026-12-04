import type { DynamicSuperopSpec } from '../isa/dynamic-superops.js';
import type { NodePool } from './pool.js';

export interface VmBlockStart {
  readonly id: number;
  readonly offset: number;
}

export interface VmHandler {
  readonly tryStart: number;
  readonly tryEnd: number;
  readonly catchOffset: number;
  readonly catchSlot: number | null;
  /** Mesh node that owns `catchOffset` when it differs from the current node. */
  readonly catchNode?: number;
}

/** Execution engine for one chaos hop (`docs/IR.md` §4.12). */
export type ChaosEngineId = 0 | 1 | 2 | 3 | 4;

/** Stable plugin names; `combinator-spine` lands in `M3.2a`, `invertible-dag` in `M3.2b`. */
export type ChaosEngineName =
  | 'braid'
  | 'map-queue'
  | 'gen-ping-pong'
  | 'combinator-spine'
  | 'invertible-dag';

/** Pure `Int32` op removed from a cold block and folded into a chaos edge. */
export interface HijackedEdgeOp {
  readonly op: 'ADD_I32' | 'SUB_I32' | 'BIT_XOR';
  /** Resolved target physical slot (`π_B`) in the target node. */
  readonly dst: number;
  readonly a: number;
  readonly b: number;
}

/** One physical engine pass inside a chaos edge. */
export interface VmChaosHop {
  readonly engine: ChaosEngineId;
  /** Forward state seed, reverse-solved from the target route. */
  readonly ticket: number;
  /** Engine-specific micro program. */
  readonly prog: Uint8Array;
}

/** Hops crossed for one `CHAOS_JUMP` site, in execution order. */
export interface VmChaosEdge {
  readonly hops: readonly VmChaosHop[];
}

/**
 * Code and lookup tables owned by one physical mesh node of a function.
 */
export interface VmNodeCode {
  readonly nodeId: number;
  readonly code: Uint16Array;
  readonly consts: readonly unknown[];
  /** Block starts, sorted by word offset, in this node's local id space. */
  readonly blocks: readonly VmBlockStart[];
  /** Catch handlers whose try ranges live in this node. */
  readonly handlers: readonly VmHandler[];
  /** Archetype engine id (M2.2); absent means the unified engine (id 0). */
  readonly engine?: number;
  /**
   * `π_k` in logical-to-physical slot space. Present only when presets enable
   * slot permutation; code operands in this node are already physical.
   */
  readonly permutation?: readonly number[];
  /** `INV-C1` chained digest for this node. */
  readonly digest?: number;
  /** True when `code` is stored sealed and must be unsealed on spawn (`M2.4`). */
  readonly sealed?: boolean;
}

export interface VmFunction {
  /** Entry-node code. Equal to `nodes[0].code` when `nodes` is present. */
  code: Uint16Array;
  consts: readonly unknown[];
  slotCount: number;
  /** Slots 0..paramCount-1 hold arguments on entry. */
  paramCount: number;
  /** Slots where captured cells are installed when the frame is created. */
  capturedSlots: readonly number[];
  /** Block starts, sorted by word offset. */
  blocks?: readonly VmBlockStart[];
  /** Catch handlers; innermost first when ranges are identical. */
  handlers?: readonly VmHandler[];
  /**
   * Per-node code for a mesh function. Present only when the function was
   * split; absent for Phase 1 single-node output.
   */
  nodes?: readonly VmNodeCode[];
  /** Archetype engine id for a single-node function (mesh nodes carry their own). */
  engine?: number;
  /**
   * Per-cross-edge chaos hops (`M2.3`). Present only when the preset enables
   * Chaos Canopy; each entry is addressed by `CHAOS_JUMP(edgeId, salt16)`.
   */
  chaos?: readonly VmChaosEdge[];
  /** True when calls run on a resumable async execution. */
  isAsync?: boolean;
  /** True for arrow functions, which use the `this` captured at creation. */
  isArrow?: boolean;
  /** True when `code` stores physical opcode ids (`M3.1`). */
  physical?: boolean;
}

export interface VmProgram {
  functions: readonly VmFunction[];
  /**
   * Ephemeral fused handlers (`M3.3`). Ids `128..135` are ISA fixed points and
   * never travel on the wire; `runVm`/emitters read them from the program.
   */
  superops?: readonly DynamicSuperopSpec[];
}

export type SlotFile = unknown[] | Float64Array | Int32Array;

/** Mutable 1-slot box for a captured binding. */
export interface Cell {
  value: unknown;
}

/**
 * `general` is the production model: JS values, missing parameters as `undefined`.
 * The typed kinds exist only to measure representation alternatives on numeric
 * programs, and `int32` cannot represent uint32 results of `>>>` at all.
 */
export type SlotKind = 'general' | 'number' | 'mixed' | 'float64' | 'int32';

export interface GlobalCell {
  value: unknown;
  const: boolean;
}

export interface VmRunOptions {
  maxCallDepth?: number;
  /** Optional per-opcode execution counters; omit to keep the timed path clean. */
  counters?: Uint32Array;
  /** Numeric slot backing store. */
  slotKind?: SlotKind;
  /** Object side-table targeted by `LEN`/`LOAD_IDX` handle operands. */
  objects?: readonly unknown[];
  /** Global object used by `LOAD_GLOBAL`/`STORE_GLOBAL`/`TYPEOF_GLOBAL`. Default: `globalThis`. */
  globals?: Record<string, unknown>;
  /** Script-level lexical environment for top-level `let`/`const`/`class`. */
  globalLexical?: Map<string, GlobalCell>;
  /**
   * Optional node pool injection (`M2.4`). Omit to create a fresh pool for this
   * call when the program has sealed nodes.
   */
  pool?: NodePool;
  /**
   * Per-engine inverse ISA tables (`M3.1`): `engineMaps[e][physical] = logical`.
   * Required when the program carries physical opcode ids.
   */
  engineMaps?: readonly (readonly number[] | undefined)[];
  /**
   * Per-engine chaos build plans (`M3.2b`). Required when the program uses the
   * `invertible-dag` engine; plans never travel on the wire.
   */
  chaosPlans?: ReadonlyMap<number, unknown>;
  /**
   * Fused handler table for unpacked or reconstructed programs (`M3.3`).
   * Defaults to `program.superops`.
   */
  superops?: readonly DynamicSuperopSpec[];
  /**
   * Async mesh-boundary handoff (`M4.2`). Omit to keep every cross-node jump
   * synchronous; the hop budget is per call and must be `1..8`.
   */
  asyncHops?: AsyncHopPolicy;
  /** Test hook invoked once per executed handoff (`M4.2`). */
  onAsyncHop?: (fnId: number, fromNode: number, toNode: number) => void;
  /** Sync fiber interleaving (`M4.3`). Omit to keep the trampoline synchronous. */
  fiber?: FiberPolicy;
  /** Test hook invoked once per executed fiber slice (`M4.3`). */
  onFiberSlice?: (slice: FiberSliceInfo) => void;
  /** Per-call string decode (`M4.4`). Omit to decode at load time. */
  perCall?: PerCallPolicy;
  /** Live per-call diagnostics (`M4.4`). */
  perCallStats?: PerCallStats;
  /** `INV-C1` response tier (`M4.5`). Default: `passive`. */
  tamper?: TamperPolicy;
}

/** Deterministic async mesh handoff policy (`M4.2`, `ADR-0008` `D33`). */
export interface AsyncHopPolicy {
  readonly budget: number;
  readonly seed: number;
  /** Permit a hop before the first `AWAIT` (`M4.5`, opt-in). */
  readonly allowPrelude?: boolean;
}

/** `INV-C1` mismatch response (`M4.5`, `ADR-0008` `D37`). */
export type TamperPolicy = 'passive' | 'degrade' | 'trap';

/** Runtime diagnostic for Lv.2 handler synthesis (`M4.5`). */
export type SynthesisMode = 'synthesized' | 'fallback-static';

/** Sync cooperative fiber policy (`M4.3`, `ADR-0008` `D32`). */
export interface FiberPolicy {
  /** VM instructions executed between safe points. */
  readonly budget: number;
  /** Cumulative decoy step share cap, `0..0.35`. */
  readonly ratio: number;
  readonly seed: number;
}

/** Per-call string decode policy (`M4.4`, `ADR-0008` `D34`). */
export interface PerCallPolicy {
  /** `deriveSubSeed(seed, 'percall')`; scopes frame LUTs, not the wire. */
  readonly epochKey: number;
  readonly mode: 'utf16' | 'wtf8';
}

/** Live diagnostics for `perCallDecode`; mutated in place. */
export interface PerCallStats {
  calls: number;
  decodes: number;
  bytes: number;
  refCount: number;
  activeLuts: number;
  wipes: number;
}

/** Epoch lifetime for per-call LUTs (`M4.4`, `ADR-0008` `D35`). */
export interface EpochState {
  id: number;
  refCount: number;
  seq: number;
  readonly luts: Set<unknown[]>;
  readonly stats?: PerCallStats;
}

/** Accounting for one executed fiber slice (`M4.3`). */
export interface FiberSliceInfo {
  readonly business: number;
  readonly maintenance: number;
  readonly decoy: number;
}

/** Per-execution fiber state; mutated in place to avoid slice allocations. */
export interface FiberRuntimeState {
  readonly budget: number;
  /** `round(ratio * 65536)`. */
  readonly ratioQ: number;
  business: number;
  maintenance: number;
  decoy: number;
  key: number;
  random: number;
  readonly scratch: Int32Array;
}

/** A VM function value: a native callable carrying metadata in `CLOSURE_META`. */
export type VmClosure = Function;

/**
 * Metadata behind a VM function value. VM functions are real JS functions so
 * native APIs can call them; the metadata lives in a WeakMap so the function's
 * own properties stay untouched.
 */
export interface VmClosureMeta {
  readonly fnId: number;
  readonly cells: readonly Cell[];
  /** Creation-time `this`, used when this closure is an arrow function. */
  readonly thisVal: unknown;
  /** Home object for `super`, set when the closure is installed as a method. */
  home: unknown;
  readonly context: RuntimeContext;
}

/** Structural contract for `VmClass` instances to keep `types.ts` acyclic. */
export interface VmClassInstance {
  readonly ctor: VmClosure | null;
  readonly name: string;
  readonly parent: VmClassInstance | null;
  readonly prototype: Record<PropertyKey, unknown>;
}

export interface Frame {
  fn: VmFunction;
  /** Index of `fn` in `program.functions`, used as the pool key prefix. */
  fnId: number;
  /** Active mesh node; index into `fn.nodes`. Always 0 for single-node code. */
  nodeIndex: number;
  /** Active node's code words, cached so transfers do not re-resolve the node. */
  code: Uint16Array;
  /** Active node's constant pool, cached alongside `code`. */
  consts: readonly unknown[];
  slots: SlotFile;
  pc: number;
  retDst: number;
  thisVal: unknown;
  /** Incoming arguments, retained for rest parameters. */
  args: readonly unknown[];
  /** Lazily built strict `arguments` object, stable for the frame's lifetime. */
  argsObject?: Record<PropertyKey, unknown>;
  /** Instance created by `new`; a constructor return value replaces it only when object-like. */
  constructTarget: unknown;
  /** Home object for `super` lookups (class prototype, class value, or an arrow's inherited home). */
  home: unknown;
  /** Class whose constructor this frame is running, so `super()` can find the parent. */
  ctorClass: VmClassInstance | null;
  /** Guards against calling `super()` twice in one constructor. */
  superCalled: boolean;
  /** True after this frame executed an `AWAIT` (`M4.2` hop gate). */
  awaited?: boolean;
  /** Cross-node handoffs already taken by this frame (`M4.2`). */
  hops?: number;
  /** Bitmask of visited mesh nodes, used to skip loop back-edges (`M4.2`). */
  visitedNodes?: number;
  /** Per-call cache domain key (`M4.4`). */
  perCallKey?: number;
  /** Plaintext cache for the active node's blinded constants (`M4.4`). */
  perCallLut?: unknown[] | undefined;
  /** Node the current `perCallLut` was sized for (`M4.4`). */
  perCallLutNode?: number | undefined;
  /** Epoch this frame holds a reference on (`M4.4`). */
  epoch?: EpochState | undefined;
}

export interface AsyncCapability {
  readonly promise: Promise<unknown>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
}

/**
 * One VM call stack. Async calls get their own execution, so a suspension ends
 * only the frames of that call instead of unwinding the caller's stack.
 */
export interface Execution {
  readonly frames: Frame[];
  readonly capability: AsyncCapability | null;
  /** Lazily created when `RuntimeContext.fiber` is set (`M4.3`). */
  fiber?: FiberRuntimeState;
}

export interface AwaitSuspendRecord {
  readonly kind: 'await';
  readonly frames: Frame[];
  readonly frame: Frame;
  readonly dst: number;
  /** Address of the `AWAIT` instruction, used to find handlers on rejection. */
  readonly awaitPc: number;
  readonly resumePc: number;
  readonly promise: unknown;
  readonly capability: AsyncCapability;
}

/** Suspension at an async mesh boundary (`M4.2`); no promise or value is involved. */
export interface HopSuspendRecord {
  readonly kind: 'hop';
  readonly frames: Frame[];
  readonly capability: AsyncCapability;
  /** 0 = `queueMicrotask`, 1 = `Promise.resolve().then`. */
  readonly mechanism: 0 | 1;
}

export type SuspendRecord = AwaitSuspendRecord | HopSuspendRecord;

export type ExecutionOutcome =
  | { kind: 'return'; value: unknown }
  | { kind: 'settled' }
  | { kind: 'suspend'; record: SuspendRecord };

export interface RuntimeContext {
  program: VmProgram;
  maxCallDepth: number;
  counters: Uint32Array | undefined;
  objects: readonly unknown[];
  globals: Record<string, unknown>;
  globalLexical: Map<string, GlobalCell>;
  slotKind: SlotKind;
  /** Present only when the program carries sealed mesh nodes or a pool was injected. */
  pool?: NodePool;
  /** Per-engine physical→logical opcode tables (`M3.1`). */
  engineMaps?: readonly (readonly number[] | undefined)[];
  /** Per-engine chaos build plans (`M3.2b`); absent for non-DAG programs. */
  chaosPlans?: ReadonlyMap<number, unknown>;
  /** Fused handler table (`M3.3`); defaults to `program.superops`. */
  superops?: readonly DynamicSuperopSpec[];
  /** Async mesh handoff policy (`M4.2`); absent keeps all jumps synchronous. */
  asyncHops?: AsyncHopPolicy;
  /** Test hook invoked once per handoff (`M4.2`). */
  onAsyncHop?: (fnId: number, fromNode: number, toNode: number) => void;
  /** Sync fiber policy (`M4.3`); absent keeps the trampoline synchronous. */
  fiber?: FiberPolicy;
  /** Test hook invoked once per fiber slice (`M4.3`). */
  onFiberSlice?: (slice: FiberSliceInfo) => void;
  /** Per-call string decode (`M4.4`). Omit to decode at load time. */
  perCall?: PerCallPolicy;
  /** Live per-call diagnostics (`M4.4`). */
  perCallStats?: PerCallStats;
  /** `INV-C1` response tier (`M4.5`); absent means `passive`. */
  tamper?: TamperPolicy;
  /** Epoch lifetime shared by frames of this runtime (`M4.4`). */
  epoch?: EpochState;
}

/** Sentinel for a `let`/`const` binding that exists but is not initialized yet. */
export const TDZ: unique symbol = Symbol('vmify.tdz');
