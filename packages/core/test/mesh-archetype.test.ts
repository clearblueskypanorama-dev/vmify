import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { lowerProgram } from '../src/ir/lower.js';
import type { FunctionIR } from '../src/ir/types.js';
import { ARCHETYPE_ID } from '../src/mesh/archetypes.js';
import { computeLoopDepths } from '../src/ir/loops.js';
import { buildRegions } from '../src/mesh/regions.js';
import { planMeshFunction } from '../src/mesh/partition.js';

function lower(code: string): FunctionIR[] {
  const parsed = parseSync('case.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error('fixture does not parse');
  return lowerProgram(parsed.program, { sourceType: 'module' }).module.functions;
}

const MIXED = `
let s = 0;
const row = { x: 3 };
for (let i = 0; i < 8; i++) {
  s = (s + row.x + i) | 0;
}
s = { ...{ y: s } }.y;
`;

const TRY_FINALLY = `
let log = "";
try {
  for (let i = 0; i < 5; i++) log += "x";
} catch (e) {
  log = "caught";
} finally {
  log += "f";
}
out = log;
`;

const DATA_COLD = `
const a = { p: 1, q: 2 };
const b = [a.p, a.q, a.p + a.q];
out = { ...a, total: b[2] };
`;

describe('mesh region partitioner (M2.2)', () => {
  it('keeps every cycle in one region', () => {
    const fn = lower(MIXED)[0]!;
    const depths = computeLoopDepths(fn.blocks);
    const hot = fn.blocks.filter((block) => (depths.get(block.id) ?? 0) >= 1);
    expect(hot.length).toBeGreaterThan(0);
    const { regionOf } = buildRegions(fn);
    const regions = new Set(hot.map((block) => regionOf.get(block.id)));
    expect(regions.size).toBe(1);
  });

  it('keeps try/catch/finally in one region', () => {
    const fn = lower(TRY_FINALLY)[0]!;
    const { regionOf } = buildRegions(fn);
    for (const entry of fn.exceptions) {
      const anchor = regionOf.get(entry.tryStartBlock);
      if (anchor === undefined) continue;
      if (entry.catchBlock !== null) expect(regionOf.get(entry.catchBlock)).toBe(anchor);
      if (entry.finallyBlock !== null) expect(regionOf.get(entry.finallyBlock)).toBe(anchor);
    }
  });

  it('assigns archetype hints from the opcode histogram', () => {
    const fn = lower(MIXED)[0]!;
    const { regions } = buildRegions(fn);
    const loopRegion = regions.find((region) => region.blocks.length > 2)!;
    expect(['compute', 'data']).toContain(loopRegion.archetype);
    expect(ARCHETYPE_ID[loopRegion.archetype]).toBeLessThan(4);
  });

  it('never splits a hot loop or finally span when the node budget is tight', () => {
    for (const limit of [1, 2, 3, 4]) {
      const fn = lower(TRY_FINALLY)[0]!;
      const plan = planMeshFunction(fn, { archetypes: true, nodeCount: limit });
      expect(plan.nodeCount).toBeLessThanOrEqual(limit);
      expect(plan.assignments.get(fn.blocks[0]!.id)).toBe(0);
      expect(plan.nodeArchetypes).toHaveLength(plan.nodeCount);
      for (const entry of fn.exceptions) {
        if (entry.finallyBlock === null) continue;
        const node = plan.assignments.get(entry.finallyBlock);
        for (const block of fn.blocks) {
          if (block.id < entry.tryStartBlock || block.id > entry.tryEndBlock) continue;
          expect(plan.assignments.get(block.id)).toBe(node);
        }
      }
      const depths = computeLoopDepths(fn.blocks);
      for (const block of fn.blocks) {
        if ((depths.get(block.id) ?? 0) < 1) continue;
        for (const target of [block.terminator].flatMap((term) =>
          'targetBlock' in term
            ? [term.targetBlock]
            : term.op === 'JMP_IF_FALSE'
              ? [term.thenBlock, term.elseBlock]
              : term.op === 'AWAIT'
                ? [term.resumeBlock]
                : term.op === 'END_FINALLY'
                  ? [term.nextBlock]
                  : [],
        )) {
          if ((depths.get(target) ?? 0) < 1) continue;
          expect(plan.assignments.get(block.id)).toBe(plan.assignments.get(target));
        }
      }
    }
  });

  it('produces a data-dominated cold node for property-heavy straight-line code', () => {
    const fn = lower(DATA_COLD)[0]!;
    const plan = planMeshFunction(fn, { archetypes: true, nodeCount: 4 });
    const entryNode = plan.assignments.get(fn.blocks[0]!.id)!;
    expect(plan.nodeArchetypes![entryNode]).toBe(ARCHETYPE_ID.data);
  });

  it('stays on one node when the function is a single region', () => {
    const fn = lower('out = 1 + 2;')[0]!;
    const plan = planMeshFunction(fn, { archetypes: true, nodeCount: 4 });
    expect(plan.nodeCount).toBe(1);
    expect(plan.fallback).toBe(false);
    expect(plan.nodeArchetypes).toEqual([ARCHETYPE_ID.compute]);
  });
});
