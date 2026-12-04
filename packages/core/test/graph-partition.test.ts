import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileModule } from '../src/backends/register.js';
import { partitionModule } from '../src/graph/partition.js';
import { lowerProgram } from '../src/ir/lower.js';
import { collectFixedSlots } from '../src/mesh/permute.js';

/**
 * `V2-2` graph partition: blocks are grouped before assembly, slot windows come
 * only from the IR spec, and routing edges never stay inside a node.
 */

const FIXTURE = `
  function mix(a, b) {
    let total = (a + b) | 0;
    for (let i = 0; i < 3; i++) total = (total + a) | 0;
    return total;
  }
  function make(v) {
    return { value: v, read: function () { return this.value; } };
  }
  class Box {
    constructor(v) {
      this.v = v;
    }
    read() {
      return this.v;
    }
  }
  function outer(x) {
    const made = make(x);
    return mix(x, 2) + made.read() + new Box(x).read();
  }
  out = outer(1);
`;

function lowerFixture() {
  const parsed = parseSync('graph.mjs', FIXTURE, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error(parsed.errors[0]?.message);
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

describe('graph partition (V2-2)', () => {
  it('covers every block exactly once', () => {
    const module = lowerFixture();
    const graph = partitionModule(module, { seed: 1, nodeCount: 4 });
    expect(graph.functions).toHaveLength(module.functions.length);
    for (const [index, fn] of module.functions.entries()) {
      const node = graph.functions[index]!;
      const blocks = node.nodes.flatMap((region) => region.blocks);
      expect(blocks).toHaveLength(fn.blocks.length);
      for (const region of node.nodes) {
        expect(region.blocks.map((block) => block.id)).toEqual(
          region.blocks.map((_, index) => index),
        );
        expect(region.sourceBlockIds).toHaveLength(region.blocks.length);
      }
      expect(
        node.nodes.flatMap((region) => region.sourceBlockIds).sort((a, b) => a - b),
      ).toEqual(fn.blocks.map((block) => block.id).sort((a, b) => a - b));
      expect(node.nodes.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('keeps routing edges between different nodes only', () => {
    const graph = partitionModule(lowerFixture(), { seed: 1, nodeCount: 4 });
    for (const fn of graph.functions) {
      const seen = new Set<string>();
      for (const edge of fn.edges) {
        expect(edge.fromNode).not.toBe(edge.toNode);
        const key = `${edge.fromNode}:${edge.fromLocalBlock}:${edge.toNode}:${edge.toLocalBlock}`;
        expect(seen.has(key)).toBe(false);
        seen.add(key);
      }
    }
  });

  it('derives fixed slots from the IR spec exactly like the legacy pass', () => {
    const module = lowerFixture();
    const graph = partitionModule(module, { seed: 1, nodeCount: 4 });
    const program = compileModule(module);
    for (const [index, compiled] of program.functions.entries()) {
      const legacy = collectFixedSlots([compiled.code], compiled.slotCount, program.superops);
      expect(graph.functions[index]!.fixedSlots).toEqual(legacy);
    }
  });

  it('keeps fixed slots identity-mapped in the slot layout', () => {
    const graph = partitionModule(lowerFixture(), { seed: 3, nodeCount: 4 });
    for (const fn of graph.functions) {
      for (const node of fn.nodes) {
        for (const slot of fn.fixedSlots) {
          expect(node.slotLayout[slot]).toBe(slot);
        }
        expect(new Set(node.slotLayout).size).toBe(fn.localCount);
      }
    }
  });

  it('is deterministic for a seed', () => {
    const module = lowerFixture();
    expect(partitionModule(module, { seed: 7, nodeCount: 4 })).toEqual(
      partitionModule(module, { seed: 7, nodeCount: 4 }),
    );
  });
});
