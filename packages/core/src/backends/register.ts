import type { ConstantValue, FunctionIR, IrOp, IrTerminator, ModuleIR } from '../ir/types.js';
import { validateProgram } from '../isa/validate.js';
import { deriveSubSeed } from '../mutation/seed.js';
import { applyChaosPatches, planChaosEdges } from '../mesh/chaos.js';
import { planMeshFunction } from '../mesh/partition.js';
import { collectFixedSlots, makePermutation, permuteCode } from '../mesh/permute.js';
import { rewriteMeshFunction } from '../mesh/rewrite.js';
import type { MeshNodeView, MeshPartitionOptions } from '../mesh/types.js';
import { Assembler } from '../runtime/encode.js';
import { computeDigestChain } from '../runtime/integrity.js';
import type {
  ChaosEngineId,
  VmChaosEdge,
  VmFunction,
  VmHandler,
  VmNodeCode,
  VmProgram,
} from '../runtime/types.js';
import { collectUsedOpcodes } from '../runtime/used.js';
import { countSlotReads, emitBlockWithSuperops, mineRegisterSuperoperators } from './superops.js';
import type {
  BackendParadigm,
  CompiledNodeArtifact,
  NodeAssignment,
  SeededPrng,
  SuperopPlan,
  VmBackend,
} from './types.js';

/**
 * Register backend v0: lowers `FunctionIR` to the word-encoded ISA.
 *
 * v0 keeps a 1:1 virtual-register to physical-slot mapping and a per-function
 * constant pool. Slot permutation, handler tree-shaking and the compressed
 * artifact format are later phases; this stage exists to make `FunctionIR`
 * runnable so lowering can be checked against native execution.
 */

export class UnsupportedIrError extends Error {
  constructor(
    readonly kind: string,
    readonly fnId: number,
    readonly blockId: number | null,
  ) {
    super(`unsupported IR node "${kind}" in function ${String(fnId)}${blockId === null ? '' : ` block ${String(blockId)}`}`);
    this.name = 'UnsupportedIrError';
  }
}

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
 * Node-level transformations applied after assembly. `fast` leaves all three
 * off; `balanced`/`hardened` turn them on from the preset.
 */
export interface MeshSynthesisOptions {
  /** Assign each node an archetype engine id. */
  engines?: boolean;
  /** Apply a node-local slot permutation (`π_k`) to code operands. */
  pi?: boolean;
  /** Emit the `INV-C1` digest chain. */
  integrity?: boolean;
  /** Replace cross-node `MESH_JUMP` sites with `CHAOS_JUMP` edges (`M2.3`). */
  chaos?: boolean;
  /** Maximum hops per chaos edge: 1 for `balanced`, 3 for `hardened`. */
  chaosMaxHops?: 1 | 3;
  /** Test hook: force an exact engine sequence instead of the seeded policy. */
  chaosPlan?: readonly ChaosEngineId[];
  /** Per-function chaos byte budget; exceeding it collapses hops, then chaos. */
  chaosBudgetBytes?: number;
  /** Normalized 32-bit seed for permutations and digests. */
  seed?: number;
}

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
    ...(options.chaosPlan !== undefined ? { chaosPlan: options.chaosPlan } : {}),
    ...(options.chaosBudgetBytes !== undefined
      ? { chaosBudgetBytes: options.chaosBudgetBytes }
      : {}),
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
  };
  const functions = module.functions.map((fn) => {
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

interface BlockEmission {
  readonly module: ModuleIR;
  readonly fn: FunctionIR;
  readonly assembler: Assembler;
  readonly labels: ReadonlyMap<number, number>;
  readonly reads: ReadonlyMap<number, number> | undefined;
  readonly enabledSuperops: ReadonlySet<string>;
  readonly labelFor: (targetId: number, blockId: number) => number;
  readonly emitTerminator: (terminator: IrTerminator, blockId: number) => void;
  /** Prefix for "missing label" errors; the mesh path names its nodes. */
  readonly errorPrefix?: string;
}

/**
 * Places labels and emits every block of `fn`, with superoperator fusion when
 * `reads` is present. Single-node and per-node emission differ only in how
 * cross-block targets and terminators resolve, so both share this loop.
 */
function emitBlocks(emission: BlockEmission): void {
  const { module, fn, assembler, labels, reads, enabledSuperops, labelFor, emitTerminator } =
    emission;
  const prefix = emission.errorPrefix ?? '';
  for (let index = 0; index < fn.blocks.length; index++) {
    const block = fn.blocks[index]!;
    const label = labels.get(block.id);
    if (label === undefined) {
      throw new Error(`${prefix}missing label for block ${String(block.id)}`);
    }
    assembler.place(label);
    const nextBlockId = index + 1 < fn.blocks.length ? fn.blocks[index + 1]!.id : null;
    const emitOne = (op: IrOp): void => emitOp(assembler, module, fn, block.id, op);
    if (reads !== undefined) {
      emitBlockWithSuperops(assembler, module, block, nextBlockId, reads, enabledSuperops, {
        emitOp: emitOne,
        emitTerminator: (terminator) => emitTerminator(terminator, block.id),
        labelFor: (targetId) => labelFor(targetId, block.id),
      });
    } else {
      for (const op of block.ops) emitOne(op);
      emitTerminator(block.terminator, block.id);
    }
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

/**
 * Builds one `VmFunction` whose code lives in several node buffers. Labels are
 * allocated up front and cross-node targets are patched once every node has
 * been emitted, so a node can jump forward into a node assembled later.
 */
function compileMeshFunction(
  module: ModuleIR,
  fn: FunctionIR,
  views: readonly MeshNodeView[],
  enabledSuperops: ReadonlySet<string>,
  synthesis: MeshSynthesisOptions = {},
  nodeArchetypes?: readonly number[],
): VmFunction {
  if (views.length === 0) throw new Error(`mesh: function ${String(fn.id)} has no nodes`);
  const assemblers = views.map(
    () => new Assembler(fn.localCount, fn.totalParams, fn.capturedCells),
  );
  const labelsByNode: Map<number, number>[] = views.map((view, nodeIndex) => {
    const assembler = assemblers[nodeIndex]!;
    const labels = new Map<number, number>();
    for (const block of view.fn.blocks) labels.set(block.id, assembler.label());
    return labels;
  });
  // Reads are counted over the whole function: a temp's last use may live in
  // another node, and a per-node count would make peephole fusion unsound.
  const reads = enabledSuperops.size > 0 ? countSlotReads(fn) : undefined;

  views.forEach((view, nodeIndex) => {
    emitBlocks({
      module,
      fn: view.fn,
      assembler: assemblers[nodeIndex]!,
      labels: labelsByNode[nodeIndex]!,
      reads,
      enabledSuperops,
      errorPrefix: 'mesh: ',
      labelFor: (targetId, blockId) =>
        labelFor(labelsByNode[nodeIndex]!, targetId, view.fn, blockId),
      emitTerminator: (terminator, blockId) =>
        emitMeshTerminator(
          assemblers[nodeIndex]!,
          view.fn,
          blockId,
          terminator,
          labelsByNode[nodeIndex]!,
          labelsByNode,
          nodeIndex,
        ),
    });
  });

  const handlersByNode: VmHandler[][] = views.map(() => []);
  views.forEach((view, nodeIndex) => {
    for (const entry of view.fn.exceptions) {
      if (entry.finallyBlock !== null) {
        throw new UnsupportedIrError('END_FINALLY', fn.id, entry.tryStartBlock);
      }
      if (entry.catchBlock === null) {
        throw new Error(
          `mesh: function ${String(fn.id)} exception entry has no catch block`,
        );
      }
      const catchNode = entry.catchNodeId ?? nodeIndex;
      const catchLabel = labelsByNode[catchNode]?.get(entry.catchBlock);
      if (catchLabel === undefined) {
        throw new Error(
          `mesh: function ${String(fn.id)} catch block ${String(entry.catchBlock)} is missing from node ${String(catchNode)}`,
        );
      }
      const catchOffset = assemblers[catchNode]!.offsetOf(catchLabel);
      if (catchOffset === undefined) {
        throw new Error(`mesh: function ${String(fn.id)} catch block was never placed`);
      }
      const handler: VmHandler =
        catchNode === nodeIndex
          ? {
              tryStart: entry.tryStartBlock,
              tryEnd: entry.tryEndBlock,
              catchOffset,
              catchSlot: entry.catchSlot,
            }
          : {
              tryStart: entry.tryStartBlock,
              tryEnd: entry.tryEndBlock,
              catchOffset,
              catchSlot: entry.catchSlot,
              catchNode,
            };
      handlersByNode[nodeIndex]!.push(handler);
    }
  });

  assemblers.forEach((assembler) => {
    assembler.resolveMeshTargets((node, label) => assemblers[node]?.offsetOf(label));
  });
  const assembled = assemblers.map((assembler) => assembler.finish());
  let nodeCodes: VmNodeCode[] = assembled.map((code, nodeIndex) => ({
    nodeId: nodeIndex,
    code: code.code,
    consts: code.consts,
    blocks: views[nodeIndex]!.fn.blocks.map((block) => ({
      id: block.id,
      offset: assemblers[nodeIndex]!.offsetOf(labelsByNode[nodeIndex]!.get(block.id)!) ?? 0,
    })),
    handlers: handlersByNode[nodeIndex]!,
  }));

  let layouts: (readonly number[] | undefined)[] = nodeCodes.map(() => undefined);
  if (synthesis.pi === true) {
    const fixed = collectFixedSlots(
      nodeCodes.map((node) => node.code),
      fn.localCount,
    );
    const permutations = nodeCodes.map((_, index) =>
      makePermutation(fn.localCount, fixed, deriveSubSeed(synthesis.seed ?? 0, `pi:${String(fn.id)}:${String(index)}`)),
    );
    layouts = permutations;
    nodeCodes = nodeCodes.map((node, index) => {
      const permutation = permutations[index]!;
      return {
        ...node,
        code: permuteCode(node.code, permutation),
        permutation,
        handlers: node.handlers.map((handler) => {
          if (handler.catchSlot === null) return handler;
          // The catch block reads the slot in its own node's layout.
          const target = handler.catchNode ?? index;
          const physical = permutations[target]?.[handler.catchSlot] ?? handler.catchSlot;
          return { ...handler, catchSlot: physical };
        }),
      };
    });
  }

  if (synthesis.engines === true && nodeArchetypes !== undefined) {
    nodeCodes = nodeCodes.map((node, index) => ({
      ...node,
      engine: nodeArchetypes[index] ?? 0,
    }));
  }

  let chaos: readonly VmChaosEdge[] | undefined;
  const crossCatch = handlersByNode.some((list) =>
    list.some((handler) => handler.catchNode !== undefined),
  );
  if (synthesis.chaos === true && !crossCatch) {
    const plan = planChaosEdges(nodeCodes, {
      seed: synthesis.seed ?? 0,
      functionId: fn.id,
      slotCount: fn.localCount,
      maxHops: synthesis.chaosMaxHops ?? 1,
      layouts,
      ...(synthesis.chaosPlan !== undefined ? { forcedEngines: synthesis.chaosPlan } : {}),
      ...(synthesis.chaosBudgetBytes !== undefined
        ? { budgetBytes: synthesis.chaosBudgetBytes }
        : {}),
    });
    if (plan !== null) {
      chaos = plan.edges;
      nodeCodes = applyChaosPatches(nodeCodes, plan.patches);
      // Non-entry nodes never need their plaintext π at runtime: the final
      // hop leaves slots in the target layout already.
      nodeCodes = nodeCodes.map((node, index) => {
        if (index === 0 || node.permutation === undefined) return node;
        const { permutation: _omitted, ...rest } = node;
        return rest;
      });
    }
  }

  if (synthesis.integrity === true) {
    const digests = computeDigestChain(nodeCodes, chaos);
    nodeCodes = nodeCodes.map((node, index) => ({ ...node, digest: digests[index]! }));
  }

  const entry = nodeCodes[0]!;
  return {
    ...assembled[0]!,
    code: entry.code,
    consts: entry.consts,
    blocks: entry.blocks,
    handlers: entry.handlers,
    nodes: nodeCodes,
    isAsync: fn.isAsync,
    isArrow: fn.isArrow,
    ...(chaos === undefined ? {} : { chaos }),
  };
}

function emitMeshTerminator(
  assembler: Assembler,
  fn: FunctionIR,
  blockId: number,
  terminator: IrTerminator,
  labels: Map<number, number>,
  labelsByNode: readonly Map<number, number>[],
  nodeIndex: number,
): void {
  if (terminator.op === 'MESH_JUMP') {
    const targetLabels = labelsByNode[terminator.targetNodeId];
    if (targetLabels === undefined) {
      throw new Error(
        `mesh: function ${String(fn.id)} block ${String(blockId)} targets node ${String(terminator.targetNodeId)} outside the mesh`,
      );
    }
    assembler.meshJump(
      terminator.targetNodeId,
      labelFor(targetLabels, terminator.targetBlock, fn, blockId),
    );
    return;
  }
  emitTerminator(assembler, fn, blockId, terminator, labels);
}

function labelFor(labels: Map<number, number>, blockId: number, fn: FunctionIR, from: number): number {
  const label = labels.get(blockId);
  if (label === undefined) {
    throw new Error(
      `function ${String(fn.id)} block ${String(from)} branches to unknown block ${String(blockId)}`,
    );
  }
  return label;
}

function emitOp(
  assembler: Assembler,
  module: ModuleIR,
  fn: FunctionIR,
  blockId: number,
  op: IrOp,
): void {
  switch (op.op) {
    case 'CONST': {
      const constant = module.constants[op.constIdx];
      if (constant?.kind === 'regexp') {
        assembler.newRegExp(op.dst, constant.pattern, constant.flags);
        return;
      }
      assembler.loadConst(op.dst, constantToValue(constant));
      return;
    }
    case 'MOV':
      assembler.move(op.dst, op.src);
      return;
    case 'LOAD_UNINIT':
      assembler.loadUninit(op.dst);
      return;
    case 'CHECK_TDZ':
      assembler.checkTdz(op.src);
      return;
    case 'LOAD_GLOBAL':
      assembler.loadGlobal(op.dst, requireName(module, op.nameConstIdx, fn, blockId));
      return;
    case 'TYPEOF_GLOBAL':
      assembler.typeofGlobal(op.dst, requireName(module, op.nameConstIdx, fn, blockId));
      return;
    case 'STORE_GLOBAL':
      assembler.storeGlobal(requireName(module, op.nameConstIdx, fn, blockId), op.src, fn.strict);
      return;
    case 'ADD_I32':
    case 'SUB_I32':
    case 'MUL_I32':
    case 'ADD_ANY':
    case 'SUB_ANY':
    case 'MUL_ANY':
    case 'DIV_ANY':
    case 'MOD_ANY':
    case 'POW_ANY':
    case 'BIT_AND':
    case 'BIT_OR':
    case 'BIT_XOR':
    case 'SHL':
    case 'SHR':
    case 'USHR':
    case 'EQ':
    case 'NEQ':
    case 'SEQ':
    case 'SNEQ':
    case 'LT':
    case 'LTE':
    case 'GT':
    case 'GTE':
      assembler.bin(op.op, op.dst, op.a, op.b);
      return;
    case 'NEG':
    case 'POS':
    case 'NOT':
    case 'BIT_NOT':
    case 'TYPEOF':
      assembler.unary(op.op, op.dst, op.src);
      return;
    case 'VOID':
      assembler.loadConst(op.dst, undefined);
      return;
    case 'INC':
      assembler.inc(op.target);
      return;
    case 'DEC':
      assembler.dec(op.target);
      return;
    case 'POST_INC':
      assembler.postInc(op.dst, op.target);
      return;
    case 'POST_DEC':
      assembler.postDec(op.dst, op.target);
      return;
    case 'OBJ_NEW':
      assembler.objNew(op.dst);
      return;
    case 'ARR_NEW':
      assembler.arrNew(op.dst, op.count, op.startSlot);
      return;
    case 'ARR_PUSH':
      assembler.arrPush(op.array, op.src);
      return;
    case 'OBJ_SPREAD':
      assembler.objSpread(op.obj, op.src);
      return;
    case 'GET_PROP':
      assembler.getProp(op.dst, op.obj, op.key);
      return;
    case 'SET_PROP':
      assembler.setProp(op.obj, op.key, op.val, fn.strict);
      return;
    case 'DEL_PROP':
      assembler.delProp(op.dst, op.obj, op.key, fn.strict);
      return;
    case 'IN':
      assembler.hasProp(op.dst, op.key, op.obj);
      return;
    case 'CALL_DIRECT':
      assembler.callDirect(op.dst, op.fnId, op.argCount, op.argStartSlot);
      return;
    case 'CALL':
      assembler.call(op.dst, op.callee, op.argCount, op.argStartSlot);
      return;
    case 'CALL_METHOD':
      assembler.callMethod(op.dst, op.obj, op.key, op.argCount, op.argStartSlot);
      return;
    case 'GET_THIS':
      assembler.getThis(op.dst);
      return;
    case 'MAKE_FUNCTION':
      assembler.makeFunction(op.dst, op.fnId);
      return;
    case 'CELL_NEW':
      assembler.cellNew(op.dst, op.initSrc);
      return;
    case 'CELL_GET':
      assembler.cellGet(op.dst, op.cellSlot);
      return;
    case 'CELL_SET':
      assembler.cellSet(op.cellSlot, op.src);
      return;
    case 'MAKE_CLOSURE':
      assembler.makeClosure(op.dst, op.fnId, op.cellCount, op.cellStartSlot);
      return;
    case 'NEW':
      assembler.construct(op.dst, op.ctor, op.argCount, op.argStartSlot);
      return;
    case 'CALL_ARGS':
      assembler.callArgs(op.dst, op.callee, op.thisVal, op.args);
      return;
    case 'NEW_ARGS':
      assembler.newArgs(op.dst, op.ctor, op.args);
      return;
    case 'SUPER_CALL_ARGS':
      assembler.superCallArgs(op.dst, op.args);
      return;
    case 'MAKE_CLASS':
      assembler.makeClass(
        op.dst,
        op.ctor,
        op.parent,
        requireName(module, op.nameConstIdx, fn, blockId),
      );
      return;
    case 'GET_SUPER':
      assembler.getSuper(op.dst, op.key);
      return;
    case 'CALL_SUPER':
      assembler.callSuper(op.dst, op.key, op.argCount, op.argStartSlot);
      return;
    case 'SUPER_CALL':
      assembler.superCall(op.dst, op.argCount, op.argStartSlot);
      return;
    case 'SET_THIS':
      assembler.setThis(op.src);
      return;
    case 'SET_HOME':
      assembler.setHome(op.closure, op.home);
      return;
    case 'REST_ARGS':
      assembler.restArgs(op.dst, op.start);
      return;
    case 'GET_ARGS':
      assembler.getArgs(op.dst);
      return;
    case 'REQUIRE_OBJECT':
      assembler.requireObject(op.src);
      return;
    case 'ARRAY_REST':
      assembler.arrayRest(op.dst, op.src, op.start);
      return;
    case 'OBJECT_REST':
      assembler.objectRest(op.dst, op.src, op.exclusions);
      return;
    default:
      throw new UnsupportedIrError(op.op, fn.id, blockId);
  }
}

function emitTerminator(
  assembler: Assembler,
  fn: FunctionIR,
  blockId: number,
  terminator: IrTerminator,
  labels: Map<number, number>,
): void {
  switch (terminator.op) {
    case 'JMP':
      assembler.jump(labelFor(labels, terminator.targetBlock, fn, blockId));
      return;
    case 'JMP_IF_FALSE':
      assembler.jumpIfFalse(
        terminator.condSlot,
        labelFor(labels, terminator.elseBlock, fn, blockId),
      );
      assembler.jump(labelFor(labels, terminator.thenBlock, fn, blockId));
      return;
    case 'RET':
      assembler.ret(terminator.valSlot);
      return;
    case 'THROW':
      assembler.throwValue(terminator.errSlot);
      return;
    case 'AWAIT':
      assembler.awaitAt(
        terminator.dstSlot,
        terminator.promiseSlot,
        labelFor(labels, terminator.resumeBlock, fn, blockId),
      );
      return;
    default:
      throw new UnsupportedIrError(terminator.op, fn.id, blockId);
  }
}

function requireName(
  module: ModuleIR,
  constIdx: number,
  fn: FunctionIR,
  blockId: number,
): string {
  const value = constantToValue(module.constants[constIdx]);
  if (typeof value !== 'string') {
    throw new Error(
      `function ${String(fn.id)} block ${String(blockId)}: constant ${String(constIdx)} is not a global name`,
    );
  }
  return value;
}

function constantToValue(constant: ConstantValue | undefined): unknown {
  if (constant === undefined) throw new Error('constant index out of range');
  switch (constant.kind) {
    case 'null':
      return null;
    case 'undefined':
      return undefined;
    case 'boolean':
      return constant.value;
    case 'number':
      return constant.value;
    case 'bigint':
      return BigInt(constant.value);
    case 'string':
      return constant.value;
    case 'regexp':
      return new RegExp(constant.pattern, constant.flags);
  }
}
