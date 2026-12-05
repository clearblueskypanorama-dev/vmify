import type { BasicBlock, FunctionIR } from '../ir/types.js';

/** Per-function mesh decision, before block references are rewritten. */
export interface MeshFunctionPlan {
  readonly fn: FunctionIR;
  /** Number of populated nodes (1..nodeCount). */
  readonly nodeCount: number;
  /** Original block id to dense node index. */
  readonly assignments: ReadonlyMap<number, number>;
  /** Dominant archetype id per populated node (M2.2 cloud partitioner). */
  readonly nodeArchetypes?: readonly number[];
  /** Engine id per populated node (`V2-8b-3a` thermal planner). */
  readonly nodeEngines?: readonly number[];
  /** True when an invariant failure forced the whole function onto one node. */
  readonly fallback: boolean;
  /** Human-readable reason for `fallback`, for tests and diagnostics. */
  readonly fallbackReason?: string;
}

export interface MeshNodeView {
  readonly nodeIndex: number;
  /** Function view with node-local block ids and node-local targets. */
  readonly fn: FunctionIR;
  /** Node-local block id to original block id. */
  readonly localToGlobal: readonly number[];
}

export interface MeshPartitionOptions {
  /** Upper bound on populated nodes. M2.0 uses 2. */
  nodeCount?: number;
  /**
   * Raw node class per block; out-of-range results are reduced modulo.
   * `hot` is the natural-loop block set computed by the planner.
   */
  classify?: (block: BasicBlock, context: { readonly hot: ReadonlySet<number> }) => number;
  /**
   * M2.2 role-aware partition: classify edge-closed regions by opcode
   * archetype instead of hot/cold. The default stays hot/cold for callers
   * that pin the M2.0 layout (notably `compileMeshModule` without a preset).
   */
  archetypes?: boolean;
  /**
   * Thermal mixed partition (`V2-8b-3a`): dedicated nodes per hot component,
   * seeded multi-hot engines and capped camouflage spillover.
   */
  thermal?: boolean;
  /** Engine pool size for thermal node assignment (`V2-8b-3b`); defaults to 4. */
  engineCount?: number;
  readonly seed?: number;
}
