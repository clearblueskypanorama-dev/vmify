import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileMeshModule, compileModule } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { deserializeProgram, serializeProgram } from '../src/pack/serialize.js';
import { buildChaosPlans } from '../src/runtime/chaos/plans.js';
import { sealProgramNodes } from '../src/runtime/pool.js';
import type { VmProgram } from '../src/runtime/types.js';

const SOURCE = `
  const row = { x: 3 };
  let s = 0;
  for (let i = 0; i < 8; i++) s = (s + row.x + i) | 0;
  out = s;
`;

function moduleOf(code: string) {
  const parsed = parseSync('case.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error('fixture does not parse');
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function chaosProgram(): VmProgram {
  return compileMeshModule(moduleOf(SOURCE), {
    fuse: true,
    archetypes: true,
    nodeCount: 3,
    engines: true,
    pi: true,
    integrity: true,
    chaos: true,
    chaosMaxHops: 1,
    seed: 1,
  });
}

describe('packed wire v5', () => {
  it('always writes version 5', () => {
    const program = compileModule(moduleOf(SOURCE), { fuse: true });
    const bytes = serializeProgram(program);
    expect(bytes[0]).toBe(5);
    expect(deserializeProgram(bytes)).toEqual(program);
  });

  it('round-trips the chaos edge table at v5', () => {
    const program = chaosProgram();
    const bytes = serializeProgram(program);
    expect(bytes[0]).toBe(5);
    const restored = deserializeProgram(bytes);
    expect(restored).toEqual(program);
    expect(restored.functions.some((fn) => fn.chaos !== undefined)).toBe(true);
  });

  it('round-trips combinator-spine hops at v5', () => {
    const program = compileMeshModule(moduleOf(SOURCE), {
      fuse: true,
      archetypes: true,
      nodeCount: 3,
      engines: true,
      pi: true,
      integrity: true,
      chaos: true,
      chaosMaxHops: 1,
      chaosPlan: [3],
      seed: 1,
    });
    expect(
      program.functions.some((fn) =>
        (fn.chaos ?? []).some((edge) => edge.hops.some((hop) => hop.engine === 3)),
      ),
    ).toBe(true);
    const restored = deserializeProgram(serializeProgram(program));
    expect(restored).toEqual(program);
  });

  it('round-trips invertible-dag hops at v5 without serializing plans', () => {
    const program = compileMeshModule(moduleOf(SOURCE), {
      fuse: true,
      archetypes: true,
      nodeCount: 3,
      engines: true,
      pi: true,
      integrity: true,
      chaos: true,
      chaosMaxHops: 1,
      chaosPlan: [4],
      chaosPlans: buildChaosPlans(1),
      seed: 1,
    });
    expect(
      program.functions.some((fn) =>
        (fn.chaos ?? []).some((edge) => edge.hops.some((hop) => hop.engine === 4)),
      ),
    ).toBe(true);
    const restored = deserializeProgram(serializeProgram(program));
    expect(restored).toEqual(program);
  });

  it('round-trips sealed nodes at v5', () => {
    const program = sealProgramNodes(chaosProgram());
    const bytes = serializeProgram(program);
    const restored = deserializeProgram(bytes);
    expect(restored).toEqual(program);
    expect(restored.functions.some((fn) => fn.nodes?.some((node) => node.sealed === true))).toBe(
      true,
    );
  });

  it('rejects pre-v5 payloads', () => {
    const bytes = serializeProgram(chaosProgram());
    for (const version of [2, 3, 4]) {
      const legacy = bytes.slice();
      legacy[0] = version;
      expect(() => deserializeProgram(legacy)).toThrow(RangeError);
    }
  });

  it('rejects an unknown version', () => {
    const bytes = serializeProgram(chaosProgram());
    bytes[0] = 6;
    expect(() => deserializeProgram(bytes)).toThrow(RangeError);
  });

  it('rejects a truncated chaos program', () => {
    const bytes = serializeProgram(chaosProgram());
    expect(() => deserializeProgram(bytes.slice(0, bytes.length - 1))).toThrow(RangeError);
  });
});
