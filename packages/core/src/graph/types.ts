import type { ArchetypeKind } from '../ir/spec.js';
import type {
  BasicBlock,
  ConstantValue,
  ExceptionEntry,
  ModuleEntry,
} from '../ir/types.js';

/**
 * `ModuleIR` graph (`V2-2`). Partitioning and routing happen before any bytecode
 * exists, so slot layout, chaos hops and hijacked boundary ops can be decided
 * once instead of re-assembling after the fact.
 */

export type NodeId = number;
export type EdgeId = number;

export interface HijackedIrOp {
  readonly op: 'ADD_I32' | 'SUB_I32' | 'BIT_XOR';
  readonly logicalDst: number;
  readonly logicalA: number;
  readonly logicalB: number;
}

export interface MeshEdge {
  readonly id: EdgeId;
  readonly fromNode: NodeId;
  readonly fromLocalBlock: number;
  readonly toNode: NodeId;
  readonly toLocalBlock: number;
  readonly hijackedOps: readonly HijackedIrOp[];
  readonly attachments: ReadonlyMap<string, unknown>;
}

export interface RegionNode {
  readonly id: NodeId;
  readonly archetype: ArchetypeKind;
  readonly archId: string;
  readonly engineVariant: number;
  readonly isHot: boolean;
  readonly blocks: readonly BasicBlock[];
  /** Original function block id for each node-local block index. */
  readonly sourceBlockIds: readonly number[];
  readonly exceptions: readonly ExceptionEntry[];
  readonly slotLayout: readonly number[];
}

export interface MeshFunctionGraph {
  readonly fnId: number;
  readonly name: string;
  readonly strict: boolean;
  readonly isAsync: boolean;
  readonly isArrow: boolean;
  readonly paramCount: number;
  readonly totalParams: number;
  readonly localCount: number;
  readonly capturedCells: readonly number[];
  readonly fixedSlots: ReadonlySet<number>;
  readonly nodes: readonly RegionNode[];
  readonly edges: readonly MeshEdge[];
}

export interface MeshModuleGraph {
  readonly constants: readonly ConstantValue[];
  readonly functions: readonly MeshFunctionGraph[];
  readonly entries: readonly ModuleEntry[];
  readonly metadata: ReadonlyMap<string, unknown>;
}
