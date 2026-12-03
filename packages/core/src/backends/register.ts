import type { FunctionIR, ModuleIR } from '../ir/types.js';
import { validateProgram } from '../isa/validate.js';
import { planMeshFunction } from '../mesh/partition.js';
import { rewriteMeshFunction } from '../mesh/rewrite.js';
import type { MeshPartitionOptions } from '../mesh/types.js';
import { Assembler } from '../runtime/encode.js';
import type { VmFunction, VmProgram } from '../runtime/types.js';
import { collectUsedOpcodes } from '../runtime/used.js';
import { emitBlocks, emitTerminator, labelFor, UnsupportedIrError } from './emit-blocks.js';
import { compileMeshFunction, type MeshSynthesisOptions } from './pipeline.js';
import { countSlotReads, mineRegisterSuperoperators } from './superops.js';
import type {
  BackendParadigm,
  CompiledNodeArtifact,
  NodeAssignment,
  SeededPrng,
  SuperopPlan,
  VmBackend,
} from './types.js';

export { UnsupportedIrError };
export type { MeshSynthesisOptions };

/**
 * Register backend v0: lowers `FunctionIR` to the word-encoded ISA.
 *
 * v0 keeps a 1:1 virtual-register to physical-slot mapping and a per-function
 * constant pool. Slot permutation, handler tree-shaking and the compressed
 * artifact format are later phases; this stage exists to make `FunctionIR`
 * runnable so lowering can be checked against native execution.
 */

export interface CompileOptions {
  /** Run structural validation on each emitted function. Default: true. */
  validate?: boolean;
  /** Fuse Phase 1 superoperator idioms (JLT/JGT/JSEQ/JBITNZ/ADD_JMP/XOR_USHR/ROTL). Default: true. */
  fuse?: boolean;
}

export { collectUsedOpcodes };

function validateOrThrow(functions: readonly VmFunction[], label: string): void {
  const issues = validateProgram({ functions });
  if (issues.length === 0) return;
  const first = issues[0]!;
  throw new Error(
    `${label} produced invalid bytecode: ${first.code} at fn ${String(first.fnId)} pc ${String(first.pc)} (${first.message})`,
  );
}

export function compileModule(module: ModuleIR, options: CompileOptions = {}): VmProgram {
  const fuse = options.fuse ?? true;
  const enabledSuperops = fuse ? new Set<string>(PHASE1_SUPEROPS) : new Set<string>();
  const functions = module.functions.map((fn) => compileFunction(module, fn, enabledSuperops));
  if (options.validate !== false) validateOrThrow(functions, 'backend');
  return { functions };
}

const PHASE1_SUPEROPS = ['JLT', 'JGT', 'JSEQ', 'JBITNZ', 'ADD_JMP', 'XOR_USHR', 'ROTL'] as const;

export interface MeshCompileOptions extends CompileOptions, MeshPartitionOptions, MeshSynthesisOptions {}

/**
 * Compiles a module with a per-function mesh partition. The default path
 * (`compileModule`) stays single-node; the preset path passes `archetypes`
 * plus the synthesis switches.
 */
export function compileMeshModule(module: ModuleIR, options: MeshCompileOptions = {}): VmProgram {
  const fuse = options.fuse ?? true;
  const enabled = fuse ? new Set<string>(PHASE1_SUPEROPS) : new Set<string>();
  const synthesis: MeshSynthesisOptions = {
    ...(options.engines !== undefined ? { engines: options.engines } : {}),
    ...(options.pi !== undefined ? { pi: options.pi } : {}),
    ...(options.integrity !== undefined ? { integrity: options.integrity } : {}),
    ...(options.chaos !== undefined ? { chaos: options.chaos } : {}),
    ...(options.chaosMaxHops !== undefined ? { chaosMaxHops: options.chaosMaxHops } : {}),
    ...(options.chaosEngines !== undefined ? { chaosEngines: options.chaosEngines } : {}),
    ...(options.chaosPlan !== undefined ? { chaosPlan: options.chaosPlan } : {}),
    ...(options.chaosPlans !== undefined ? { chaosPlans: options.chaosPlans } : {}),
    ...(options.chaosBudgetBytes !== undefined
      ? { chaosBudgetBytes: options.chaosBudgetBytes }
      : {}),
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
  };
  const functions = module.functions.map((fn) => {
    // Stage 1 (IRPass): partition and rewrite the function IR.
    const plan = planMeshFunction(fn, {
      ...(options.nodeCount !== undefined ? { nodeCount: options.nodeCount } : {}),
      ...(options.classify !== undefined ? { classify: options.classify } : {}),
      ...(options.archetypes !== undefined ? { archetypes: options.archetypes } : {}),
    });
    if (plan.nodeCount <= 1) {
      const compiled = compileFunction(module, fn, enabled);
      if (synthesis.engines !== true) return compiled;
      return { ...compiled, engine: plan.nodeArchetypes?.[0] ?? 0 };
    }
    const rewritten = rewriteMeshFunction(fn, plan.assignments, plan.nodeCount);
    return compileMeshFunction(
      module,
      fn,
      rewritten.nodes,
      enabled,
      synthesis,
      plan.nodeArchetypes,
    );
  });
  if (options.validate !== false) validateOrThrow(functions, 'mesh backend');
  return { functions };
}

/**
 * `VmBackend` implementation for the Register VM paradigm.
 * Phase 1 implements single-node compilation, superoperator mining/fusion,
 * and used-opcode collection for handler tree-shaking.
 */
export class RegisterBackend implements VmBackend {
  readonly paradigm: BackendParadigm = 'register';

  mineSuperoperators(assignment: NodeAssignment): SuperopPlan {
    return mineRegisterSuperoperators(assignment);
  }

  compileNode(
    module: ModuleIR,
    assignment: NodeAssignment,
    superops: SuperopPlan,
    _prng: SeededPrng,
  ): CompiledNodeArtifact {
    const enabled = assignment.superopsEnabled
      ? new Set(superops.patterns.map((pattern) => pattern.name))
      : new Set<string>();
    const compiled = assignment.functions.map((fn) => compileFunction(module, fn, enabled));
    validateOrThrow(compiled, `RegisterBackend node ${String(assignment.nodeId)}`);

    const usedOpcodes = collectUsedOpcodes({ functions: compiled });
    const blockOffsets = new Map<string, number>();
    let totalWords = 0;
    compiled.forEach((fn, idx) => {
      const fnId = assignment.functions[idx]!.id;
      for (const block of fn.blocks ?? []) {
        blockOffsets.set(`${String(fnId)}:${String(block.id)}`, totalWords + block.offset);
      }
      totalWords += fn.code.length;
    });

    const rawBytecode = new Uint8Array(totalWords * 2);
    const view = new DataView(rawBytecode.buffer);
    let wordPos = 0;
    for (const fn of compiled) {
      for (let i = 0; i < fn.code.length; i++) {
        view.setUint16(wordPos * 2, fn.code[i]!, true);
        wordPos++;
      }
    }

    return {
      nodeId: assignment.nodeId,
      paradigm: this.paradigm,
      usedOpcodes,
      rawBytecode,
      blockOffsets,
      handlerAstFragments: {},
      staticDigestInput: rawBytecode.slice(0, Math.min(rawBytecode.length, 64)),
    };
  }
}

function compileFunction(
  module: ModuleIR,
  fn: FunctionIR,
  enabledSuperops: ReadonlySet<string>,
): VmFunction {
  if (fn.localCount < fn.totalParams) {
    throw new Error(
      `function ${String(fn.id)} has localCount ${String(fn.localCount)} < totalParams ${String(fn.totalParams)}`,
    );
  }
  const assembler = new Assembler(fn.localCount, fn.totalParams, fn.capturedCells);
  const labels = new Map<number, number>();
  for (const block of fn.blocks) labels.set(block.id, assembler.label());
  const reads = enabledSuperops.size > 0 ? countSlotReads(fn) : undefined;

  emitBlocks({
    module,
    fn,
    assembler,
    labels,
    reads,
    enabledSuperops,
    labelFor: (targetId, blockId) => labelFor(labels, targetId, fn, blockId),
    emitTerminator: (terminator, blockId) =>
      emitTerminator(assembler, fn, blockId, terminator, labels),
  });

  const blocks = fn.blocks.map((block) => ({
    id: block.id,
    offset: assembler.offsetOf(labels.get(block.id)!) ?? 0,
  }));
  const handlers = fn.exceptions.map((entry) => {
    if (entry.finallyBlock !== null) {
      throw new UnsupportedIrError('END_FINALLY', fn.id, entry.tryStartBlock);
    }
    const catchLabel = labels.get(entry.catchBlock ?? -1);
    const catchOffset = catchLabel === undefined ? undefined : assembler.offsetOf(catchLabel);
    if (catchOffset === undefined) {
      throw new Error(`function ${String(fn.id)} exception entry has no catch block offset`);
    }
    return {
      tryStart: entry.tryStartBlock,
      tryEnd: entry.tryEndBlock,
      catchOffset,
      catchSlot: entry.catchSlot,
    };
  });

  const assembled = assembler.finish();
  return { ...assembled, blocks, handlers, isAsync: fn.isAsync, isArrow: fn.isArrow };
}
