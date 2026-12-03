// Mesh planner, loop-aware partitioner, slot permutation, and INV-C1 static digest chain (Phase 2).
export type {
  MeshFunctionPlan,
  MeshNodeView,
  MeshPartitionOptions,
  MeshRewriteResult,
} from './types.js';
export {
  ARCHETYPES,
  ARCHETYPE_ID,
  IR_ONLY_ARCHETYPE,
  OP_ARCHETYPE,
  TERMINATOR_ARCHETYPE,
  archetypeId,
  archetypeName,
  opArchetype,
  terminatorArchetype,
  type Archetype,
} from './archetypes.js';
export { classifyHotCold, planMeshFunction, terminatorTargets } from './partition.js';
export * from './profile.js';
export { rewriteMeshFunction } from './rewrite.js';
