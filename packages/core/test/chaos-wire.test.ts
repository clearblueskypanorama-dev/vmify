import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import type { ModuleIR } from '../src/ir/types.js';
import { lowerProgram } from '../src/ir/lower.js';
import { deserializeProgram, serializeProgram } from '../src/pack/serialize.js';
import type { PipelineRecipe } from '../src/pipeline/presets.js';
import { runRegisterPipeline } from '../src/pipeline/register.js';
import { buildChaosPlans } from '../src/runtime/chaos/plans.js';
import { sealProgramNodes } from '../src/runtime/pool.js';
import type { ChaosEngineId, VmProgram } from '../src/runtime/types.js';

const SOURCE = `
  const row = { x: 3 };
  let s = 0;
  for (let i = 0; i < 8; i++) s = (s + row.x + i) | 0;
  out = s;
`;

function moduleOf(code: string): ModuleIR {
  const parsed = parseSync('case.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error('fixture does not parse');
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

const RECIPE: PipelineRecipe = {
  version: 'v2',
  nodeCount: 1,
  fuse: true,
  dynamicSuperops: false,
};

function programOf(
  nodeCount = 1,
  engines: readonly ChaosEngineId[] = [0, 1, 3, 4],
): VmProgram {
  return runRegisterPipeline(moduleOf(SOURCE), { ...RECIPE, nodeCount }, {
    seed: 1,
    nodeCount,
    chaos: {
      seed: 1,
      maxHops: 1,
      engines,
      budgetBytes: 4096,
      plans: buildChaosPlans(1, engines),
    },
  }).compilation.program;
}

function chaosProgram(engines: readonly ChaosEngineId[] = [0, 1, 3]): VmProgram {
  return programOf(3, engines);
}

/** `targetRoute` is build-only metadata; the wire round-trip omits it. */
function wireView(program: VmProgram): VmProgram {
  return {
    ...program,
    functions: program.functions.map((fn) =>
      fn.chaos === undefined
        ? fn
        : { ...fn, chaos: fn.chaos.map((edge) => ({ hops: edge.hops })) },
    ),
  };
}

describe('packed wire v6', () => {
  it('always writes version 6', () => {
    const program = programOf(1);
    const bytes = serializeProgram(program);
    expect(bytes[0]).toBe(6);
    expect(deserializeProgram(bytes)).toEqual(wireView(program));
  });

  it('round-trips the chaos edge table at v6', () => {
    const program = chaosProgram();
    const bytes = serializeProgram(program);
    expect(bytes[0]).toBe(6);
    const restored = deserializeProgram(bytes);
    expect(restored).toEqual(wireView(program));
    expect(restored.functions.some((fn) => fn.chaos !== undefined)).toBe(true);
  });

  it('round-trips combinator-spine hops at v6', () => {
    const program = chaosProgram([3]);
    expect(
      program.functions.some((fn) =>
        (fn.chaos ?? []).some((edge) => edge.hops.some((hop) => hop.engine === 3)),
      ),
    ).toBe(true);
    const restored = deserializeProgram(serializeProgram(program));
    expect(restored).toEqual(wireView(program));
  });

  it('round-trips invertible-dag hops at v6 without serializing plans', () => {
    const program = chaosProgram([4]);
    expect(
      program.functions.some((fn) =>
        (fn.chaos ?? []).some((edge) => edge.hops.some((hop) => hop.engine === 4)),
      ),
    ).toBe(true);
    const restored = deserializeProgram(serializeProgram(program));
    expect(restored).toEqual(wireView(program));
  });

  it('round-trips sealed nodes at v6', () => {
    const program = sealProgramNodes(chaosProgram());
    const bytes = serializeProgram(program);
    const restored = deserializeProgram(bytes);
    expect(restored).toEqual(wireView(program));
    expect(restored.functions.some((fn) => fn.nodes?.some((node) => node.sealed === true))).toBe(
      true,
    );
  });

  it('rejects pre-v6 payloads', () => {
    const bytes = serializeProgram(chaosProgram());
    for (const version of [2, 3, 4, 5]) {
      const legacy = bytes.slice();
      legacy[0] = version;
      expect(() => deserializeProgram(legacy)).toThrow(RangeError);
    }
  });

  it('rejects an unknown version', () => {
    const bytes = serializeProgram(chaosProgram());
    bytes[0] = 7;
    expect(() => deserializeProgram(bytes)).toThrow(RangeError);
  });

  it('rejects a truncated chaos program', () => {
    const bytes = serializeProgram(chaosProgram());
    expect(() => deserializeProgram(bytes.slice(0, bytes.length - 1))).toThrow(RangeError);
  });
});
