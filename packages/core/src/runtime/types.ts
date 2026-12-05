import type { DynamicSuperopSpec } from '../isa/dynamic-superops.js';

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

/** Affine slot codec carried by a chaos edge tail (`V2-8d`). */
export interface AffineEdgeOp {
  readonly op: 'AFFINE32';
  readonly dst: number;
  readonly a: number;
  readonly odd: number;
  readonly add: number;
}

/** XOR-mask slot codec carried by a chaos edge tail (`V2-8d`). */
export interface XorMaskEdgeOp {
  readonly op: 'XOR_MASK';
  readonly dst: number;
  readonly a: number;
  readonly mask: number;
}

/** Every op the `invertible-dag` edge tail can execute. */
export type EdgeTailOp = HijackedEdgeOp | AffineEdgeOp | XorMaskEdgeOp;

/** One physical engine pass inside a chaos edge. */
export interface VmChaosHop {
  readonly engine: ChaosEngineId;
  /** Forward state seed, reverse-solved from the target route. */
  readonly ticket: number;
  /** Engine-specific micro program. */
  readonly prog: Uint8Array;
  /** Root-key ticket for the 2-lane output (`V2-8c`); absent for frozen presets. */
  readonly key?: number;
}

/** Hops crossed for one `CHAOS_JUMP` site, in execution order. */
export interface VmChaosEdge {
  readonly hops: readonly VmChaosHop[];
  /** Build-only final `(targetNode << 16) | targetPc`; never serialized. */
  readonly targetRoute?: number;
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
  /** Cold-node Rolling Fetch mask (`V2-8c`). */
  readonly rolling?: boolean;
  /** Physical slots that stay live across this hot node but are never used (`V2-8e`). */
  readonly quiescentSlots?: readonly number[];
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
   * Root-key ticket (`V2-8c`): `R_0 ^ H_full_expected` once Silent Poisoning
   * (`V2-8c` c-3) has run.
   */
  rootKey?: number;
  /**
   * `H_full_expected` (`V2-8c` c-3). Only `passive`/`trap` write it to the
   * wire; `degrade` keeps it build-only.
   */
  expectedHash?: number;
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

export interface GlobalCell {
  value: unknown;
  const: boolean;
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

/** A VM function value: a native callable carrying metadata in `CLOSURE_META`. */
export type VmClosure = Function;

/** Structural contract for `VmClass` instances to keep `types.ts` acyclic. */
export interface VmClassInstance {
  readonly ctor: VmClosure | null;
  readonly name: string;
  readonly parent: VmClassInstance | null;
  readonly prototype: Record<PropertyKey, unknown>;
}

/** Sentinel for a `let`/`const` binding that exists but is not initialized yet. */
export const TDZ: unique symbol = Symbol('vmify.tdz');
