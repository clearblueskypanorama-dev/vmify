import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileMeshModule } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { buildEngineMaps } from '../src/isa/maps.js';
import { remapProgramOpcodes } from '../src/isa/remap.js';
import { validateProgram } from '../src/isa/validate.js';
import { deserializeProgram, serializeProgram } from '../src/pack/serialize.js';
import { analyzeProgram } from '../src/runtime/analysis.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';
import type { VmProgram } from '../src/runtime/types.js';
import { runVm } from '../src/runtime/vm.js';

const SOURCE = `
  let s = 0;
  for (let i = 0; i < 12; i++) {
    if (i % 3 === 0) s = (s + i * 5) | 0;
    else s = (s - i) | 0;
  }
  globalThis.__isa_out = s;
`;

const SEED = 0x5eed;

function moduleOf(code: string) {
  const parsed = parseSync('isa.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error('fixture does not parse');
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function meshProgram(): VmProgram {
  return compileMeshModule(moduleOf(SOURCE), {
    fuse: true,
    archetypes: true,
    nodeCount: 3,
    engines: true,
    pi: true,
    integrity: true,
    chaos: true,
    chaosMaxHops: 1,
    seed: SEED,
  });
}

function remap(program: VmProgram) {
  const maps = buildEngineMaps(SEED);
  return { maps, analysis: analyzeProgram(program), physical: remapProgramOpcodes(program, maps) };
}

describe('ISA opcode remap (M3.1a)', () => {
  it('replaces opcode words and marks the program physical', () => {
    const program = meshProgram();
    const { physical } = remap(program);
    expect(physical.functions.every((fn) => fn.physical === true)).toBe(true);
    expect(
      physical.functions.flatMap((fn) => (fn.nodes ?? []).map((node) => [...node.code])),
    ).not.toEqual(program.functions.flatMap((fn) => (fn.nodes ?? []).map((node) => [...node.code])));
    expect(() => validateProgram(physical)).toThrow(/logical opcodes/);
  });

  it('keeps logical execution and physical execution in parity', () => {
    const program = meshProgram();
    const { maps, physical } = remap(program);
    (globalThis as Record<string, unknown>).__isa_out = undefined;
    expect(runVm(program, 0)).toBe(undefined);
    const expected = (globalThis as Record<string, unknown>).__isa_out;

    (globalThis as Record<string, unknown>).__isa_out = undefined;
    expect(
      runVm(physical, 0, [], { engineMaps: maps.map((map) => map.dec) }),
    ).toBe(undefined);
    expect((globalThis as Record<string, unknown>).__isa_out).toBe(expected);
  });

  it('requires engine maps for a physical program', () => {
    const { physical } = remap(meshProgram());
    expect(() => runVm(physical, 0)).toThrow(/engineMaps/);
  });

  it('emits physical case labels and executes the bundle', () => {
    const { analysis, maps, physical } = remap(meshProgram());
    const code = emitStandaloneRuntime(physical, {
      analysis,
      maps,
      seed: SEED,
      maxCallDepth: 12000,
    });
    expect(code).toContain('case ');
    (globalThis as Record<string, unknown>).__isa_out = undefined;
    new Function(`${code}\n__vmify_run(0, [], void 0);`)();
    expect((globalThis as Record<string, unknown>).__isa_out).toBe(42);
  });

  it('round-trips the physical flag through wire v5', () => {
    const { maps, physical } = remap(meshProgram());
    const restored = deserializeProgram(serializeProgram(physical));
    expect(restored).toEqual(physical);
    (globalThis as Record<string, unknown>).__isa_out = undefined;
    runVm(restored, 0, [], { engineMaps: maps.map((map) => map.dec) });
    expect((globalThis as Record<string, unknown>).__isa_out).toBe(42);
  });
});
