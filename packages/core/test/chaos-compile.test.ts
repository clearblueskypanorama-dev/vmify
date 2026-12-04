import { describe, expect, it } from 'vitest';
import { Op } from '../src/isa/spec.js';
import { planChaosEdges } from '../src/mesh/chaos.js';
import type { ChaosEngineId, VmNodeCode } from '../src/runtime/types.js';

/**
 * Chaos planner limits. Execution parity for the v2 canopy lives in
 * `register-chaos.test.ts`; this file covers the planner's deterministic
 * fallback and budget rules.
 */

function syntheticNodes(): VmNodeCode[] {
  return [
    {
      nodeId: 0,
      code: new Uint16Array([Op.MESH_JUMP, 1, 0]),
      consts: [],
      blocks: [{ id: 0, offset: 0 }],
      handlers: [],
    },
    {
      nodeId: 1,
      code: new Uint16Array([Op.RET, 0]),
      consts: [],
      blocks: [{ id: 0, offset: 0 }],
      handlers: [],
    },
  ];
}

describe('chaos planner limits', () => {
  it('picks first hops uniformly from the enabled pool', () => {
    const seen = new Set<ChaosEngineId>();
    for (let seed = 1; seed <= 80; seed++) {
      const plan = planChaosEdges(syntheticNodes(), {
        seed,
        functionId: 0,
        slotCount: 8,
        maxHops: 1,
        layouts: [undefined, undefined],
        enabledEngines: [0, 1, 3],
      });
      expect(plan).not.toBeNull();
      for (const edge of plan!.edges) {
        expect(edge.hops[0]!.engine).not.toBe(2);
        seen.add(edge.hops[0]!.engine);
      }
    }
    expect([...seen].sort()).toEqual([0, 1, 3]);
  });

  it('never assigns engine 2 to a one-hop edge', () => {
    for (let seed = 1; seed <= 80; seed++) {
      const plan = planChaosEdges(syntheticNodes(), {
        seed,
        functionId: 0,
        slotCount: 8,
        maxHops: 1,
        layouts: [undefined, undefined],
        enabledEngines: [0, 1, 2, 3, 4],
      });
      expect(plan).not.toBeNull();
      for (const edge of plan!.edges) {
        if (edge.hops.length === 1) expect(edge.hops[0]!.engine).not.toBe(2);
      }
    }
  });

  it('walks the one-way fallback chain instead of cycling', () => {
    const requirements: readonly [number, readonly ChaosEngineId[], ChaosEngineId][] = [
      [100, [0], 0],
      [100, [1], 1],
      [200, [2], 2],
      [200, [0], 1],
      [300, [0], 1],
      [300, [2], 1],
      [200, [3], 3],
      [300, [3], 1],
    ];
    for (const [slotCount, forced, expected] of requirements) {
      const plan = planChaosEdges(syntheticNodes(), {
        seed: 1,
        functionId: 0,
        slotCount,
        maxHops: 1,
        layouts: [undefined, undefined],
        forcedEngines: forced,
      });
      expect(plan, `N=${String(slotCount)} plan ${forced.join(',')}`).not.toBeNull();
      expect(plan!.edges[0]!.hops[0]!.engine).toBe(expected);
    }

    for (const slotCount of [362, 400]) {
      for (const forced of [[0], [1], [2]] as const) {
        const plan = planChaosEdges(syntheticNodes(), {
          seed: 1,
          functionId: 0,
          slotCount,
          maxHops: 1,
          layouts: [undefined, undefined],
          forcedEngines: forced,
        });
        expect(plan, `N=${String(slotCount)} must fall back`).toBeNull();
      }
    }
  });

  it('rejects a plan over the byte budget', () => {
    const plan = planChaosEdges(syntheticNodes(), {
      seed: 1,
      functionId: 0,
      slotCount: 300,
      maxHops: 1,
      layouts: [undefined, undefined],
      forcedEngines: [1],
      budgetBytes: 1,
    });
    expect(plan).toBeNull();
  });

  it('drops forced multi-hop chain down to 1-hop when 3-hop exceeds budget', () => {
    const full = planChaosEdges(syntheticNodes(), {
      seed: 1,
      functionId: 0,
      slotCount: 8,
      maxHops: 3,
      layouts: [undefined, undefined],
      forcedEngines: [0, 1, 2],
    });
    const oneHop = planChaosEdges(syntheticNodes(), {
      seed: 1,
      functionId: 0,
      slotCount: 8,
      maxHops: 1,
      layouts: [undefined, undefined],
      forcedEngines: [0],
    });
    expect(full).not.toBeNull();
    expect(oneHop).not.toBeNull();
    expect(full!.bytes).toBeGreaterThan(oneHop!.bytes);
    const collapsed = planChaosEdges(syntheticNodes(), {
      seed: 1,
      functionId: 0,
      slotCount: 8,
      maxHops: 3,
      layouts: [undefined, undefined],
      forcedEngines: [0, 1, 2],
      budgetBytes: oneHop!.bytes,
    });
    expect(collapsed).not.toBeNull();
    expect(collapsed!.edges[0]!.hops.length).toBe(1);
  });
});
