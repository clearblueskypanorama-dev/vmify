import type { FunctionIR, ModuleIR } from '../ir/types.js';
import { validateProgram } from '../isa/validate.js';
import {
  buildDynamicSuperopPlan,
  type DynamicSuperopPlan,
} from './dynamic-superops.js';
import type { DynamicSuperopSites } from '../isa/dynamic-superops.js';
import { findEntangleCandidates } from '../mesh/entangle.js';
import { planMeshFunction } from '../mesh/partition.js';
import { rewriteMeshFunction } from '../mesh/rewrite.js';
import type { MeshPartitionOptions } from '../mesh/types.js';
import { Assembler } from '../runtime/encode.js';
import type { VmFunction, VmProgram } from '../runtime/types.js';
import { collectUsedOpcodes } from '../runtime/used.js';
import { emitBlocks, emitTerminator, labelFor, UnsupportedIrError } from './emit-blocks.js';
import {
  compileMeshFunction,
  type MeshEdgeCapture,
  type MeshEdgeCommit,
  type MeshSynthesisOptions,
} from './pipeline.js';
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

function validateOrThrow(
  functions: readonly VmFunction[],
  label: string,
  superops?: DynamicSuperopPlan['superops'],
): void {
  const issues = validateProgram({ functions }, { ...(superops === undefined ? {} : { superops }) });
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

export interface MeshCompileOptions extends CompileOptions, MeshPartitionOptions, MeshSynthesisOptions {
  /** Fuse hot-block runs into ephemeral handlers (`M3.3a`). */
  dynamicSuperops?: boolean;
}

/**
 * Compiles a module with a per-function mesh partition. The default path
 * (`compileModule`) stays single-node; the preset path passes `archetypes`
 * plus the synthesis switches.
 */
export function compileMeshModule(module: ModuleIR, options: MeshCompileOptions = {}): VmProgram {
  const fuse = options.fuse ?? true;
  const enabled = fuse ? new Set<string>(PHASE1_SUPEROPS) : new Set<string>();
  const dynamicPlan =
    options.dynamicSuperops === true
      ? buildDynamicSuperopPlan(module.functions, options.seed ?? 0)
      : undefined;
  const synthesis: MeshSynthesisOptions = {
    ...(options.engines !== undefined ? { engines: options.engines } : {}),
    ...(options.pi !== undefined ? { pi: options.pi } : {}),
    ...(options.integrity !== undefined ? { integrity: options.integrity } : {}),
    ...(options.chaos !== undefined ? { chaos: options.chaos } : {}),
    ...(options.chaosMaxHops !== undefined ? { chaosMaxHops: options.chaosMaxHops } : {}),
    ...(options.chaosEngines !== undefined ? { chaosEngines: options.chaosEngines } : {}),
    ...(options.chaosPlan !== undefined ? { chaosPlan: options.chaosPlan } : {}),
    ...(options.chaosPlans !== undefined ? { chaosPlans: options.chaosPlans } : {}),
    ...(options.boundaryEntanglement !== undefined
      ? { boundaryEntanglement: options.boundaryEntanglement }
      : {}),
    ...(options.meshDisablePassB !== undefined
      ? { meshDisablePassB: options.meshDisablePassB }
      : {}),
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
    const dynamicSites = dynamicPlan?.sites.get(fn.id);
    const dynamicReads = dynamicPlan?.reads.get(fn.id);
    const functionSynthesis: MeshSynthesisOptions = {
      ...synthesis,
      ...(dynamicPlan === undefined ? {} : { dynamicSuperopSpecs: dynamicPlan.superops }),
      ...(dynamicSites === undefined ? {} : { dynamicSites }),
      ...(dynamicReads === undefined ? {} : { dynamicReads }),
    };
    if (plan.nodeCount <= 1) {
      const compiled = compileFunction(module, fn, enabled, dynamicSites, dynamicReads);
      if (synthesis.engines !== true) return compiled;
      return { ...compiled, engine: plan.nodeArchetypes?.[0] ?? 0 };
    }
    const excluded = dynamicExclusions(dynamicSites);
    const candidates =
      synthesis.boundaryEntanglement === true
        ? findEntangleCandidates(fn, plan.assignments, excluded)
        : undefined;
    const passAViews = rewriteMeshFunction(fn, plan.assignments, plan.nodeCount);
    let captureA: MeshEdgeCapture | undefined;
    const passA = compileMeshFunction(
      module,
      fn,
      passAViews.nodes,
      enabled,
      {
        ...functionSynthesis,
        ...(candidates === undefined ? {} : { hijackCandidates: candidates }),
      },
      plan.nodeArchetypes,
      {
        onEdgePlan: (capture) => {
          captureA = capture;
        },
      },
    );
    if (
      synthesis.meshDisablePassB !== true &&
      captureA !== undefined &&
      captureA.commits.length > 0
    ) {
      try {
        const removeOps = removeOpsFromCommits(captureA.commits);
        const passBViews = rewriteMeshFunction(
          fn,
          plan.assignments,
          plan.nodeCount,
          removeOps,
        );
        let captureB: MeshEdgeCapture | undefined;
        const passB = compileMeshFunction(
          module,
          fn,
          passBViews.nodes,
          enabled,
          {
            ...functionSynthesis,
            ...(candidates === undefined ? {} : { hijackCandidates: candidates }),
            forcedEdgeEngines: new Map(
              captureA.assignments.map((assignment) => [
                assignment.edgeKey,
                assignment.engines,
              ]),
            ),
            forcedLayouts: captureA.layouts,
            attachHijacks: true,
            dynamicRemoved: removeOps,
          },
          plan.nodeArchetypes,
          {
            onEdgePlan: (capture) => {
              captureB = capture;
            },
          },
        );
        if (
          captureB !== undefined &&
          edgePlansReproduce(captureA, captureB) &&
          validateProgram(
            { functions: [passB] },
            {
              functionCount: module.functions.length,
              ...(dynamicPlan === undefined ? {} : { superops: dynamicPlan.superops }),
            },
          ).length === 0
        ) {
          return passB;
        }
      } catch {
        // Atomic fallback: pass A keeps the original ops and has no hijack tail.
      }
    }
    return passA;
  });
  if (options.validate !== false) validateOrThrow(functions, 'mesh backend', dynamicPlan?.superops);
  return {
    functions,
    ...(dynamicPlan === undefined || dynamicPlan.superops.length === 0
      ? {}
      : { superops: dynamicPlan.superops }),
  };
}

function dynamicExclusions(
  sites: DynamicSuperopSites | undefined,
): ReadonlySet<string> | undefined {
  if (sites === undefined) return undefined;
  const excluded = new Set<string>();
  for (const [blockId, list] of sites) {
    for (const site of list) {
      for (let offset = 0; offset < site.length; offset++) {
        excluded.add(`${String(blockId)}:${String(site.start + offset)}`);
      }
    }
  }
  return excluded;
}

function removeOpsFromCommits(
  commits: readonly MeshEdgeCommit[],
): Map<number, Set<number>> {
  const byBlock = new Map<number, Set<number>>();
  for (const commit of commits) {
    for (const removed of commit.removeOps) {
      let set = byBlock.get(removed.blockId);
      if (set === undefined) {
        set = new Set<number>();
        byBlock.set(removed.blockId, set);
      }
      set.add(removed.opIndex);
    }
  }
  return byBlock;
}

/** Pass B must reproduce every edge key, engine sequence and forced `π_k`. */
function edgePlansReproduce(left: MeshEdgeCapture, right: MeshEdgeCapture): boolean {
  if (left.layouts.length !== right.layouts.length) return false;
  for (let index = 0; index < left.layouts.length; index++) {
    const a = left.layouts[index];
    const b = right.layouts[index];
    if (a === undefined || b === undefined) {
      if (a !== b) return false;
      continue;
    }
    if (a.length !== b.length) return false;
    for (let slot = 0; slot < a.length; slot++) {
      if (a[slot] !== b[slot]) return false;
    }
  }
  if (left.assignments.length !== right.assignments.length) return false;
  const before = new Map(left.assignments.map((assignment) => [assignment.edgeKey, assignment]));
  for (const next of right.assignments) {
    const previous = before.get(next.edgeKey);
    if (previous === undefined) return false;
    if (previous.engines.length !== next.engines.length) return false;
    for (let hop = 0; hop < previous.engines.length; hop++) {
      if (previous.engines[hop] !== next.engines[hop]) return false;
    }
    if (previous.targetNode !== next.targetNode) return false;
    const previousRemoved = previous.removeOps ?? [];
    const nextRemoved = next.removeOps ?? [];
    if (previousRemoved.length !== nextRemoved.length) return false;
    for (let index = 0; index < previousRemoved.length; index++) {
      const a = previousRemoved[index]!;
      const b = nextRemoved[index]!;
      if (a.blockId !== b.blockId || a.opIndex !== b.opIndex || a.op !== b.op) return false;
    }
    const previousOps = previous.hijackedOps ?? [];
    const nextOps = next.hijackedOps ?? [];
    if (previousOps.length !== nextOps.length) return false;
    for (let index = 0; index < previousOps.length; index++) {
      const a = previousOps[index]!;
      const b = nextOps[index]!;
      if (a.op !== b.op || a.dst !== b.dst || a.a !== b.a || a.b !== b.b) return false;
    }
  }
  return true;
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
  dynamicSites?: DynamicSuperopSites,
  dynamicReads?: ReadonlyMap<number, number>,
): VmFunction {
  if (fn.localCount < fn.totalParams) {
    throw new Error(
      `function ${String(fn.id)} has localCount ${String(fn.localCount)} < totalParams ${String(fn.totalParams)}`,
    );
  }
  const assembler = new Assembler(fn.localCount, fn.totalParams, fn.capturedCells);
  const labels = new Map<number, number>();
  for (const block of fn.blocks) labels.set(block.id, assembler.label());
  const reads =
    dynamicReads ?? (enabledSuperops.size > 0 ? countSlotReads(fn) : undefined);

  emitBlocks({
    module,
    fn,
    assembler,
    labels,
    reads,
    enabledSuperops,
    ...(dynamicSites === undefined ? {} : { dynamicSites }),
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
