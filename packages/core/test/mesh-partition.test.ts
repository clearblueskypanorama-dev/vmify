import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileMeshModule } from '../src/backends/register.js';
import type { FunctionIR } from '../src/ir/types.js';
import { lowerProgram } from '../src/ir/lower.js';
import { Op, instructionSize } from '../src/isa/spec.js';
import { validateProgram } from '../src/isa/validate.js';
import { planMeshFunction, rewriteMeshFunction, terminatorTargets } from '../src/mesh/index.js';
import type { ModuleIR } from '../src/ir/types.js';

function lowerModule(code: string): ModuleIR {
  const parsed = parseSync('case.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error('fixture does not parse');
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function lower(code: string): FunctionIR[] {
  return lowerModule(code).functions;
}

function usesOpcode(code: Uint16Array, opcode: number): boolean {
  let pc = 0;
  while (pc < code.length) {
    if (code[pc] === opcode) return true;
    pc += instructionSize(code[pc]!);
  }
  return false;
}

const LOOP = `
let s = 0;
for (let i = 0; i < 6; i++) s += i * 2;
out = s;
`;

const TRY_LOOP = `
let s = 0;
try {
  for (let i = 0; i < 6; i++) {
    if (i === 4) throw new Error("boom");
    s += i;
  }
} catch (e) {
  s = -1;
}
out = s;
`;

describe('mesh partition (M2.0)', () => {
  it('assigns every block once and keeps hot edges on one node', () => {
    const functions = lower(LOOP);
    for (const fn of functions) {
      const byId = new Map(fn.blocks.map((block) => [block.id, block]));
      const plan = planMeshFunction(fn);
      expect(plan.assignments.size).toBe(fn.blocks.length);
      for (const block of fn.blocks) {
        expect(plan.assignments.has(block.id)).toBe(true);
        if (block.loopDepth < 1) continue;
        for (const target of terminatorTargets(block.terminator)) {
          const targetBlock = byId.get(target);
          if (targetBlock === undefined || targetBlock.loopDepth < 1) continue;
          expect(plan.assignments.get(block.id)).toBe(plan.assignments.get(targetBlock.id));
        }
      }
      const used = [...new Set(plan.assignments.values())].sort((a, b) => a - b);
      expect(used).toEqual([...Array(used.length).keys()]);
      expect(plan.nodeCount).toBe(used.length);
    }
  });

  it('splits the cold entry from the hot loop', () => {
    const entry = lower(LOOP)[0]!;
    const plan = planMeshFunction(entry);
    expect(plan.nodeCount).toBe(2);
    const cold = entry.blocks.filter((block) => block.loopDepth === 0);
    const hot = entry.blocks.filter((block) => block.loopDepth >= 1);
    expect(cold.length).toBeGreaterThan(0);
    expect(hot.length).toBeGreaterThan(0);
    // Node 0 always owns the entry block so a new frame starts at pc 0.
    expect(plan.assignments.get(entry.blocks[0]!.id)).toBe(0);
    const coldNodes = new Set(cold.map((block) => plan.assignments.get(block.id)));
    const hotNodes = new Set(hot.map((block) => plan.assignments.get(block.id)));
    expect(coldNodes.size).toBe(1);
    expect(hotNodes.size).toBe(1);
    expect([...hotNodes][0]).not.toBe([...coldNodes][0]);
  });

  it('rewrites every cross-node reference and keeps local ids dense', () => {
    const functions = lower(TRY_LOOP);
    const fn = functions[0]!;
    const plan = planMeshFunction(fn);
    const rewritten = rewriteMeshFunction(fn, plan.assignments, plan.nodeCount);
    expect(rewritten.nodes).toHaveLength(plan.nodeCount);

    let crossEdges = 0;
    for (const node of rewritten.nodes) {
      expect(node.fn.blocks.map((block) => block.id)).toEqual([
        ...Array(node.fn.blocks.length).keys(),
      ]);
      const localIds = new Set(node.fn.blocks.map((block) => block.id));
      for (const block of node.fn.blocks) {
        const term = block.terminator;
        if (term.op === 'MESH_JUMP') {
          crossEdges++;
          expect(term.targetNodeId).toBeLessThan(plan.nodeCount);
          expect(term.targetNodeId).not.toBe(node.nodeIndex);
          const target = rewritten.nodes[term.targetNodeId]!;
          expect(target.fn.blocks.some((candidate) => candidate.id === term.targetBlock)).toBe(
            true,
          );
        }
        if (term.op === 'JMP') expect(localIds.has(term.targetBlock)).toBe(true);
        if (term.op === 'JMP_IF_FALSE') {
          expect(localIds.has(term.thenBlock)).toBe(true);
          expect(localIds.has(term.elseBlock)).toBe(true);
        }
        if (term.op === 'AWAIT') expect(localIds.has(term.resumeBlock)).toBe(true);
        if (term.op === 'END_FINALLY') expect(localIds.has(term.nextBlock)).toBe(true);
      }
    }
    expect(crossEdges).toBeGreaterThan(0);
  });

  it('records a cross-node catch handler', () => {
    const fn = lower(TRY_LOOP)[0]!;
    const plan = planMeshFunction(fn);
    const rewritten = rewriteMeshFunction(fn, plan.assignments, plan.nodeCount);
    const crossCatch = rewritten.nodes.flatMap((node) =>
      node.fn.exceptions.filter((entry) => entry.catchNodeId !== undefined),
    );
    expect(crossCatch.length).toBeGreaterThan(0);
    for (const entry of crossCatch) {
      expect(entry.catchNodeId).toBeLessThan(plan.nodeCount);
    }
  });

  it('falls back to a single node when a custom classifier splits a hot loop', () => {
    const fn: FunctionIR = {
      id: 0,
      name: 'f',
      strict: true,
      isAsync: false,
      isArrow: false,
      usesArguments: false,
      isMappedArguments: false,
      paramCount: 0,
      totalParams: 0,
      localCount: 1,
      capturedCells: [],
      blocks: [
        { id: 0, loopDepth: 1, isHotLoop: true, ops: [], terminator: { op: 'JMP', targetBlock: 1 } },
        { id: 1, loopDepth: 1, isHotLoop: true, ops: [], terminator: { op: 'JMP', targetBlock: 0 } },
      ],
      exceptions: [],
    };
    const plan = planMeshFunction(fn, { classify: (block) => block.id % 2 });
    expect(plan.fallback).toBe(true);
    expect(plan.nodeCount).toBe(1);
    expect(plan.assignments.get(0)).toBe(0);
    expect(plan.assignments.get(1)).toBe(0);
  });

  it('compiles a loop function into two nodes with a MESH_JUMP', () => {
    const program = compileMeshModule(lowerModule(LOOP));
    const meshFunctions = program.functions.filter((fn) => fn.nodes !== undefined);
    expect(meshFunctions.length).toBeGreaterThan(0);
    const codes = meshFunctions.flatMap((fn) => fn.nodes!.map((node) => node.code));
    expect(codes.some((code) => usesOpcode(code, Op.MESH_JUMP))).toBe(true);
  });

  it('flags invalid cross-node handler targets in validateProgram', () => {
    const program = compileMeshModule(lowerModule(TRY_LOOP));
    const meshFn = program.functions.find((fn) => fn.nodes !== undefined)!;
    const nodeWithHandler = meshFn.nodes!.find((node) =>
      node.handlers.some((h) => h.catchNode !== undefined),
    )!;
    const handler = nodeWithHandler.handlers.find((h) => h.catchNode !== undefined)!;

    const badCatchNodeFn = {
      ...meshFn,
      nodes: meshFn.nodes!.map((node) =>
        node === nodeWithHandler
          ? {
              ...node,
              handlers: [{ ...handler, catchNode: meshFn.nodes!.length + 5 }],
            }
          : node,
      ),
    };
    expect(
      validateProgram({ functions: [badCatchNodeFn] }).some((i) => i.code === 'bad_mesh_target'),
    ).toBe(true);

    const badCatchOffsetFn = {
      ...meshFn,
      nodes: meshFn.nodes!.map((node) =>
        node === nodeWithHandler
          ? {
              ...node,
              handlers: [{ ...handler, catchOffset: 1 }],
            }
          : node,
      ),
    };
    expect(
      validateProgram({ functions: [badCatchOffsetFn] }).some((i) => i.code === 'bad_mesh_target'),
    ).toBe(true);
  });
});
