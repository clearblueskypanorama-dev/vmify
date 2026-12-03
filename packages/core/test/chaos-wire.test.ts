import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileMeshModule, compileModule } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { deserializeProgram, serializeProgram } from '../src/pack/serialize.js';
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

describe('packed wire v3', () => {
  it('keeps version 2 when no function has chaos', () => {
    const program = compileModule(moduleOf(SOURCE), { fuse: true });
    const bytes = serializeProgram(program);
    expect(bytes[0]).toBe(2);
    expect(deserializeProgram(bytes)).toEqual(program);
  });

  it('writes version 3 and round-trips the edge table', () => {
    const program = chaosProgram();
    const bytes = serializeProgram(program);
    expect(bytes[0]).toBe(3);
    const restored = deserializeProgram(bytes);
    expect(restored).toEqual(program);
    expect(restored.functions.some((fn) => fn.chaos !== undefined)).toBe(true);
  });

  it('keeps v2 payloads readable by the v3 reader', () => {
    const legacy = serializeProgram(compileModule(moduleOf(SOURCE), { fuse: true }));
    const restored = deserializeProgram(legacy);
    expect(restored.functions.every((fn) => fn.chaos === undefined)).toBe(true);
  });

  it('rejects an unknown version', () => {
    const bytes = serializeProgram(chaosProgram());
    bytes[0] = 4;
    expect(() => deserializeProgram(bytes)).toThrow(RangeError);
  });

  it('rejects a truncated chaos program', () => {
    const bytes = serializeProgram(chaosProgram());
    expect(() => deserializeProgram(bytes.slice(0, bytes.length - 1))).toThrow(RangeError);
  });
});
