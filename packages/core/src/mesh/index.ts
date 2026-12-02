// Mesh planner, loop-aware partitioner, slot permutation, and INV-C1 static digest chain (Phase 2).
export type {
  MeshFunctionPlan,
  MeshNodeView,
  MeshPartitionOptions,
  MeshRewriteResult,
} from './types.js';
export { classifyHotCold, planMeshFunction, terminatorTargets } from './partition.js';
export { rewriteMeshFunction } from './rewrite.js';
