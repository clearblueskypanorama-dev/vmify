import type { BasicBlock, ExceptionEntry, IrTerminator } from '../../ir/types.js';
import type {
  MeshFunctionGraph,
  MeshModuleGraph,
  RegionNode,
} from '../../graph/types.js';
import type { DynamicSuperopSpec } from '../../isa/dynamic-superops.js';
import { planQuiescentSlots } from '../../graph/decoy.js';
import { permuteCode } from '../../mesh/permute.js';
import type { CompiledNode } from '../../pipeline/types.js';
import { Assembler } from '../../runtime/encode.js';
import type {
  VmBlockStart,
  VmFunction,
  VmHandler,
  VmNodeCode,
  VmProgram,
} from '../../runtime/types.js';
import { usedOpcodesOfCode } from '../../runtime/used.js';
import {
  UnsupportedIrError,
  constantToValue,
  emitRegisterMeshTerminator,
  emitRegisterOp,
} from './emit.js';
import {
  buildRegisterPeepholePlan,
  countBlockReads,
  type ColdFusion,
  type MatchedSpan,
  type PeepholeScope,
  type RegisterPeepholePlan,
} from './peephole.js';
import {
  validateRegisterProgram,
  type RegisterNodePayload,
} from './validator.js';

/**
 * Register architecture compiler (`V2-3a`).
 *
 * A `MeshModuleGraph` is normalised into per-node views once, then each node is
 * assembled from the single peephole plan. Cross-node terminators become
 * `MESH_JUMP` before assembly, so the compiler never re-assembles a function
 * to discover a physical target.
 */

export interface RegisterCompileOptions {
  readonly fuse?: boolean;
  readonly dynamicSuperops?: boolean;
  /** Fold cold semantic templates (`V2-8b-2`). */
  readonly coldSuperops?: boolean;
  /** Apply each node's graph `slotLayout` and record it as `π_k` (`V2-4b`). */
  readonly slotPermutation?: boolean;
  /** Record archetype engine ids for per-engine ISA dispatch (`V2-4c`). */
  readonly engines?: boolean;
  /** Attach Tier 1 quiescent slot lists to hot nodes (`V2-8e`). */
  readonly decoySlots?: boolean;
  readonly seed?: number;
  /** Run whole-program validation after assembly. Default: true. */
  readonly validate?: boolean;
}

export interface RegisterFunctionCompilation {
  readonly fnId: number;
  readonly nodes: readonly CompiledNode<RegisterNodePayload>[];
}

export interface RegisterCompilation {
  readonly program: VmProgram;
  readonly plan: RegisterPeepholePlan;
  readonly functions: readonly RegisterFunctionCompilation[];
}

interface NodeView {
  readonly nodeIndex: number;
  readonly source: RegionNode;
  readonly blocks: readonly BasicBlock[];
  readonly exceptions: readonly ExceptionEntry[];
}

interface LocatedBlock {
  readonly node: number;
  readonly local: number;
}

function scopeId(fnId: number, nodeId: number): string {
  return `${String(fnId)}:${String(nodeId)}`;
}

function remapHandlerSlots(
  handlers: readonly VmHandler[],
  nodeIndex: number,
  permutations: readonly (readonly number[])[] | undefined,
): VmHandler[] {
  if (permutations === undefined) return [...handlers];
  return handlers.map((handler) => {
    if (handler.catchSlot === null) return handler;
    const target = handler.catchNode ?? nodeIndex;
    const physical = permutations[target]?.[handler.catchSlot] ?? handler.catchSlot;
    return { ...handler, catchSlot: physical };
  });
}

function consecutiveRuns(ids: readonly number[]): number[][] {
  const runs: number[][] = [];
  let current: number[] = [];
  for (const id of ids) {
    const previous = current[current.length - 1];
    if (previous !== undefined && id !== previous + 1) {
      runs.push(current);
      current = [];
    }
    current.push(id);
  }
  if (current.length > 0) runs.push(current);
  return runs;
}

/** Rewrites every cross-node reference and splits exception ranges per node. */
function normalizeFunction(fn: MeshFunctionGraph): readonly NodeView[] {
  const located = new Map<number, LocatedBlock>();
  fn.nodes.forEach((node, nodeIndex) => {
    node.sourceBlockIds.forEach((source, local) => located.set(source, { node: nodeIndex, local }));
  });

  const locate = (target: number): LocatedBlock => {
    const entry = located.get(target);
    if (entry === undefined) {
      throw new Error(`mesh: function ${String(fn.fnId)} block ${String(target)} is not in a node`);
    }
    return entry;
  };

  const blocksByNode: BasicBlock[][] = fn.nodes.map((node) => node.blocks.map((block) => ({ ...block })));

  const addBridge = (sourceNode: number, target: LocatedBlock): number => {
    const local = blocksByNode[sourceNode]!.length;
    blocksByNode[sourceNode]!.push({
      id: local,
      loopDepth: 0,
      isHotLoop: false,
      ops: [],
      terminator: {
        op: 'MESH_JUMP',
        targetNodeId: target.node,
        targetBlock: target.local,
      },
    });
    return local;
  };

  const edgeOf = (sourceNode: number, target: number): number => {
    const entry = locate(target);
    return entry.node === sourceNode ? entry.local : addBridge(sourceNode, entry);
  };

  const retarget = (sourceNode: number, target: number): IrTerminator => {
    const entry = locate(target);
    return entry.node === sourceNode
      ? { op: 'JMP', targetBlock: entry.local }
      : { op: 'MESH_JUMP', targetNodeId: entry.node, targetBlock: entry.local };
  };

  fn.nodes.forEach((node, nodeIndex) => {
    node.blocks.forEach((original, local) => {
      const copy = blocksByNode[nodeIndex]![local]!;
      const term = original.terminator;
      switch (term.op) {
        case 'JMP':
          copy.terminator = retarget(nodeIndex, term.targetBlock);
          break;
        case 'JMP_IF_FALSE':
          copy.terminator = {
            op: 'JMP_IF_FALSE',
            condSlot: term.condSlot,
            thenBlock: edgeOf(nodeIndex, term.thenBlock),
            elseBlock: edgeOf(nodeIndex, term.elseBlock),
          };
          break;
        case 'AWAIT':
          copy.terminator = {
            op: 'AWAIT',
            dstSlot: term.dstSlot,
            promiseSlot: term.promiseSlot,
            resumeBlock: edgeOf(nodeIndex, term.resumeBlock),
          };
          break;
        case 'END_FINALLY':
          copy.terminator = {
            op: 'END_FINALLY',
            nextBlock: edgeOf(nodeIndex, term.nextBlock),
          };
          break;
        case 'MESH_JUMP':
          copy.terminator = retarget(nodeIndex, term.targetBlock);
          break;
        case 'RET':
        case 'THROW':
          copy.terminator = term;
          break;
      }
    });
  });

  const exceptionsByNode: ExceptionEntry[][] = fn.nodes.map(() => []);
  fn.nodes.forEach((node, nodeIndex) => {
    for (const entry of node.exceptions) {
      if (entry.finallyBlock !== null) {
        throw new UnsupportedIrError('END_FINALLY', fn.fnId, entry.tryStartBlock);
      }
      const tryLocals: number[] = [];
      node.sourceBlockIds.forEach((source, local) => {
        if (source >= entry.tryStartBlock && source <= entry.tryEndBlock) {
          tryLocals.push(local);
        }
      });
      if (tryLocals.length === 0) continue;

      const catchEntry = entry.catchBlock === null ? null : locate(entry.catchBlock);
      if (catchEntry === null) {
        throw new Error(
          `function ${String(fn.fnId)} exception entry has no catch block`,
        );
      }
      for (const run of consecutiveRuns(tryLocals)) {
        const split: ExceptionEntry = {
          tryStartBlock: run[0]!,
          tryEndBlock: run[run.length - 1]!,
          catchBlock: catchEntry.local,
          catchSlot: entry.catchSlot,
          finallyBlock: null,
        };
        if (catchEntry.node !== nodeIndex) split.catchNodeId = catchEntry.node;
        exceptionsByNode[nodeIndex]!.push(split);
      }
    }
  });

  return fn.nodes.map((node, nodeIndex) => ({
    nodeIndex,
    source: node,
    blocks: blocksByNode[nodeIndex]!,
    exceptions: exceptionsByNode[nodeIndex]!,
  }));
}

function emitSpan(
  assembler: Assembler,
  module: MeshModuleGraph,
  fn: MeshFunctionGraph,
  block: BasicBlock,
  nextBlockId: number | null,
  span: MatchedSpan,
  labelOf: (targetBlock: number) => number,
): void {
  const thenJump = (thenBlock: number): void => {
    if (thenBlock !== nextBlockId) assembler.jump(labelOf(thenBlock));
  };
  const fusion = span.fusion;
  switch (fusion.kind) {
    case 'jlt':
      assembler.jlt(fusion.a, fusion.b, labelOf(fusion.elseBlock));
      thenJump(fusion.thenBlock);
      return;
    case 'jgt':
      assembler.jgt(fusion.a, fusion.b, labelOf(fusion.elseBlock));
      thenJump(fusion.thenBlock);
      return;
    case 'jseq':
      assembler.jseq(fusion.a, fusion.b, labelOf(fusion.elseBlock));
      thenJump(fusion.thenBlock);
      return;
    case 'jbitnz':
      assembler.jbitnz(fusion.a, fusion.b, labelOf(fusion.elseBlock));
      thenJump(fusion.thenBlock);
      return;
    case 'add_jmp':
      if (fusion.keepConst !== undefined) {
        emitRegisterOp(
          assembler,
          module,
          fn.fnId,
          block.id,
          fn.strict,
          {
            op: 'CONST',
            dst: fusion.keepConst.dst,
            constIdx: fusion.keepConst.constIdx,
          },
        );
      }
      assembler.addJmp(fusion.dst, fusion.stepSlot, labelOf(fusion.targetBlock));
      return;
    case 'xor_ushr':
      assembler.xorUshr(fusion.dst, fusion.shiftSlot);
      return;
    case 'rotl':
      if (fusion.dst !== fusion.from) assembler.move(fusion.dst, fusion.from);
      assembler.rotl(fusion.dst, fusion.shiftSlot);
      return;
    case 'dynamic':
      assembler.dynamicSuperop(fusion.spec.id, fusion.words);
      return;
    case 'cold': {
      const words = coldWords(assembler, module, fusion);
      if (words !== null) {
        assembler.dynamicSuperop(fusion.id, words);
        return;
      }
      // The global name is not a string, so the fused handler cannot reproduce
      // `LOAD_GLOBAL`; emit the original window instead.
      for (let offset = 0; offset < span.length; offset++) {
        emitRegisterOp(
          assembler,
          module,
          fn.fnId,
          block.id,
          fn.strict,
          block.ops[span.start + offset]!,
        );
      }
      return;
    }
  }
}

/** Resolves cold fusion words; `null` means the window must be emitted as-is. */
function coldWords(
  assembler: Assembler,
  module: MeshModuleGraph,
  fusion: ColdFusion,
): number[] | null {
  const constant = (index: number | undefined): unknown => {
    if (index === undefined) throw new RangeError('cold fusion is missing a constant');
    return constantToValue(module.constants[index]);
  };
  const slot = (index: number | undefined): number => {
    if (index === undefined) throw new RangeError('cold fusion is missing a slot');
    return index;
  };
  switch (fusion.template) {
    case 'load-global-prop': {
      const name = constant(fusion.nameConstIdx);
      if (typeof name !== 'string') return null;
      return [
        fusion.dst,
        assembler.constantIndex(name),
        assembler.constantIndex(constant(fusion.keyConstIdx)),
      ];
    }
    case 'get-prop-const':
      return [fusion.dst, slot(fusion.src), assembler.constantIndex(constant(fusion.keyConstIdx))];
    case 'const-add-i32':
      return [
        fusion.dst,
        slot(fusion.src),
        assembler.constantIndex(constant(fusion.valueConstIdx)),
      ];
  }
}

function emitBlock(
  assembler: Assembler,
  module: MeshModuleGraph,
  fn: MeshFunctionGraph,
  block: BasicBlock,
  nextBlockId: number | null,
  spans: readonly MatchedSpan[] | undefined,
  labelOf: (targetBlock: number) => number,
  emitTerminator: (terminator: IrTerminator, blockId: number) => void,
): void {
  let cursor = 0;
  let consumedTerminator = false;
  for (const span of spans ?? []) {
    for (let index = cursor; index < span.start; index++) {
      emitRegisterOp(assembler, module, fn.fnId, block.id, fn.strict, block.ops[index]!);
    }
    emitSpan(assembler, module, fn, block, nextBlockId, span, labelOf);
    cursor = span.start + span.length;
    consumedTerminator = span.consumesTerminator;
  }
  for (let index = cursor; index < block.ops.length; index++) {
    emitRegisterOp(assembler, module, fn.fnId, block.id, fn.strict, block.ops[index]!);
  }
  if (consumedTerminator) return;

  const term = block.terminator;
  if (term.op === 'JMP' && term.targetBlock === nextBlockId && nextBlockId !== null) return;
  if (
    term.op === 'JMP_IF_FALSE' &&
    term.thenBlock === nextBlockId &&
    nextBlockId !== null
  ) {
    assembler.jumpIfFalse(term.condSlot, labelOf(term.elseBlock));
    return;
  }
  emitTerminator(term, block.id);
}

function compileFunction(
  fn: MeshFunctionGraph,
  views: readonly NodeView[],
  module: MeshModuleGraph,
  plan: RegisterPeepholePlan,
  superops: readonly DynamicSuperopSpec[],
  slotPermutation: boolean,
  engines: boolean,
): {
  readonly fnId: number;
  readonly vm: VmFunction;
  readonly nodes: readonly CompiledNode<RegisterNodePayload>[];
} {
  if (fn.localCount < fn.totalParams) {
    throw new Error(
      `function ${String(fn.fnId)} has localCount ${String(fn.localCount)} < totalParams ${String(fn.totalParams)}`,
    );
  }
  const assemblers = views.map(
    () => new Assembler(fn.localCount, fn.totalParams, fn.capturedCells),
  );
  const labelsByNode: Map<number, number>[] = views.map((view, nodeIndex) => {
    const labels = new Map<number, number>();
    for (const block of view.blocks) labels.set(block.id, assemblers[nodeIndex]!.label());
    return labels;
  });

  views.forEach((view, nodeIndex) => {
    const assembler = assemblers[nodeIndex]!;
    const labels = labelsByNode[nodeIndex]!;
    const spans = plan.spans.get(scopeId(fn.fnId, view.source.id));
    const labelOf = (target: number): number => {
      const label = labels.get(target);
      if (label === undefined) {
        throw new Error(
          `function ${String(fn.fnId)} node ${String(nodeIndex)} branches to unknown local block ${String(target)}`,
        );
      }
      return label;
    };
    const emitTerminator = (terminator: IrTerminator, blockId: number): void => {
      emitRegisterMeshTerminator(
        assembler,
        fn.fnId,
        blockId,
        terminator,
        labelsByNode,
        nodeIndex,
      );
    };

    for (let index = 0; index < view.blocks.length; index++) {
      const block = view.blocks[index]!;
      const label = labels.get(block.id);
      if (label === undefined) throw new Error('missing node label');
      assembler.place(label);
      const nextBlockId =
        index + 1 < view.blocks.length ? view.blocks[index + 1]!.id : null;
      emitBlock(
        assembler,
        module,
        fn,
        block,
        nextBlockId,
        spans?.get(block.id),
        labelOf,
        emitTerminator,
      );
    }
  });

  const handlersByNode: VmHandler[][] = views.map(() => []);
  views.forEach((view, nodeIndex) => {
    for (const entry of view.exceptions) {
      if (entry.catchBlock === null) {
        throw new Error(
          `function ${String(fn.fnId)} exception entry has no catch block`,
        );
      }
      const catchNode = entry.catchNodeId ?? nodeIndex;
      const catchLabel = labelsByNode[catchNode]?.get(entry.catchBlock);
      if (catchLabel === undefined) {
        throw new Error(
          `mesh: function ${String(fn.fnId)} catch block ${String(entry.catchBlock)} is missing from node ${String(catchNode)}`,
        );
      }
      const catchOffset = assemblers[catchNode]!.offsetOf(catchLabel);
      if (catchOffset === undefined) {
        throw new Error(`mesh: function ${String(fn.fnId)} catch block was never placed`);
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

  for (const assembler of assemblers) {
    assembler.resolveMeshTargets((node, label) => assemblers[node]?.offsetOf(label));
  }
  const assembled = assemblers.map((assembler) => assembler.finish());

  const permutations = slotPermutation
    ? views.map((view) => view.source.slotLayout)
    : undefined;
  const permutedCode = assembled.map((code, nodeIndex) =>
    permutations === undefined
      ? code.code
      : permuteCode(code.code, permutations[nodeIndex]!, superops),
  );
  const remappedHandlers: VmHandler[][] = handlersByNode.map((handlers, nodeIndex) =>
    remapHandlerSlots(handlers, nodeIndex, permutations),
  );

  const vmNodes: VmNodeCode[] = assembled.map((code, nodeIndex) => {
    const blocks: VmBlockStart[] = views[nodeIndex]!.blocks.map((block) => ({
      id: block.id,
      offset:
        assemblers[nodeIndex]!.offsetOf(labelsByNode[nodeIndex]!.get(block.id)!) ?? 0,
    }));
    return {
      nodeId: nodeIndex,
      code: permutedCode[nodeIndex]!,
      consts: code.consts,
      blocks,
      handlers: remappedHandlers[nodeIndex]!,
      ...(permutations === undefined
        ? {}
        : { permutation: permutations[nodeIndex]! }),
      ...(engines ? { engine: views[nodeIndex]!.source.engineVariant } : {}),
    };
  });

  const compiledNodes: CompiledNode<RegisterNodePayload>[] = vmNodes.map(
    (nodeCode, nodeIndex) => ({
      nodeId: nodeIndex,
      archId: 'register',
      fnId: fn.fnId,
      blocks: nodeCode.blocks,
      usedOpcodes: usedOpcodesOfCode(nodeCode.code, new Set<number>(), superops),
      payload: {
        code: nodeCode.code,
        consts: nodeCode.consts,
        blocks: nodeCode.blocks,
        handlers: nodeCode.handlers,
        localCount: fn.localCount,
        paramCount: fn.totalParams,
        capturedSlots: fn.capturedCells,
        superops,
      },
    }),
  );

  const entry = assembled[0]!;
  const vm: VmFunction = {
    ...entry,
    code: permutedCode[0]!,
    consts: entry.consts,
    blocks: vmNodes[0]!.blocks,
    handlers: vmNodes[0]!.handlers,
    isAsync: fn.isAsync,
    isArrow: fn.isArrow,
    ...(engines ? { engine: vmNodes[0]!.engine ?? 0 } : {}),
    ...(permutations !== undefined || vmNodes.length > 1 ? { nodes: vmNodes } : {}),
  };
  return { fnId: fn.fnId, vm, nodes: compiledNodes };
}

/** Compiles a partitioned module with the register architecture. */
export function compileRegisterModule(
  graph: MeshModuleGraph,
  options: RegisterCompileOptions = {},
): RegisterCompilation {
  const seed = options.seed ?? 0;
  const normalized = graph.functions.map((fn) => ({ fn, views: normalizeFunction(fn) }));
  const scopes: PeepholeScope[] = [];
  for (const { fn, views } of normalized) {
    const reads = countBlockReads(views.flatMap((view) => [...view.blocks]));
    for (const view of views) {
      scopes.push({
        scopeId: scopeId(fn.fnId, view.source.id),
        blocks: view.blocks,
        reads,
        constNumber: (constIdx) => {
          const constant = graph.constants[constIdx];
          return constant?.kind === 'number' ? constant.value : undefined;
        },
      });
    }
  }
  const plan = buildRegisterPeepholePlan(scopes, {
    fuse: options.fuse ?? true,
    dynamicSuperops: options.dynamicSuperops === true,
    coldSuperops: options.coldSuperops === true,
    seed,
  });
  const superops = plan.superops;

  const compiled = normalized.map(({ fn, views }) => {
    const entry = compileFunction(
      fn,
      views,
      graph,
      plan,
      superops,
      options.slotPermutation === true,
      options.engines === true,
    );
    if (options.decoySlots !== true) return entry;
    const planSlots = planQuiescentSlots(fn);
    const nodes = entry.vm.nodes?.map((node, index) => {
      const logical = planSlots.get(index);
      if (logical === undefined) {
        return fn.nodes[index]?.isHot === true
          ? { ...node, quiescentSlots: [] }
          : node;
      }
      return {
        ...node,
        quiescentSlots: logical.map((slot) => node.permutation?.[slot] ?? slot),
      };
    });
    return nodes === undefined
      ? entry
      : { ...entry, vm: { ...entry.vm, nodes } };
  });
  const program: VmProgram = {
    functions: compiled.map((entry) => entry.vm),
    ...(superops.length === 0 ? {} : { superops }),
  };

  if (options.validate !== false) {
    const issues = validateRegisterProgram(program);
    const first = issues[0];
    if (first !== undefined) {
      throw new Error(
        `register compiler produced invalid bytecode: ${first.code} at fn ${String(first.fnId)} pc ${String(first.pc)} (${first.message})`,
      );
    }
  }

  return {
    program,
    plan,
    functions: compiled.map((entry) => ({ fnId: entry.fnId, nodes: entry.nodes })),
  };
}
