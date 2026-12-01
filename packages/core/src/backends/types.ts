import type { FunctionIR, ModuleIR } from '../ir/types.js';

export type BackendParadigm = 'register' | 'stack' | 'wasm';

export interface SeededPrng {
  nextU32(): number;
  nextFloat(): number;
  nextInt(maxExclusive: number): number;
}

export interface SuperopPattern {
  id: number;
  name: string;
  opcodes: string[];
  frequency: number;
}

export interface SuperopPlan {
  patterns: SuperopPattern[];
}

export interface NodeAssignment {
  nodeId: number;
  paradigm: BackendParadigm;
  variantSeed: number;
  functions: FunctionIR[];
  assignedBlocks: Map<number, Set<number>>;
  slotPermutation: number[];
  superopsEnabled: boolean;
  mbaEnabled: boolean;
  decoyHandlerRatio: number;
}

export interface CompiledNodeArtifact {
  nodeId: number;
  paradigm: BackendParadigm;
  usedOpcodes: Set<number>;
  rawBytecode: Uint8Array;
  blockOffsets: Map<string, number>;
  handlerAstFragments: Record<number, string>;
  staticDigestInput: Uint8Array;
}

export interface VmBackend {
  readonly paradigm: BackendParadigm;
  mineSuperoperators(assignment: NodeAssignment): SuperopPlan;
  compileNode(
    module: ModuleIR,
    assignment: NodeAssignment,
    superops: SuperopPlan,
    prng: SeededPrng,
  ): CompiledNodeArtifact;
}
