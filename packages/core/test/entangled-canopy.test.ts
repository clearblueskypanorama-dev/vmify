import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { obfuscate } from '../src/index.js';
import { lowerProgram } from '../src/ir/lower.js';
import { fetchMask } from '../src/isa/remap.js';
import { Op } from '../src/isa/spec.js';
import { applyRolling, validateRollingProgram } from '../src/mesh/rolling.js';
import { deriveSubSeed } from '../src/mutation/seed.js';
import { compilePresetModule } from '../src/pipeline/compile.js';

const SOURCE = `
function step(n) {
  let s = 0;
  for (let i = 0; i < n; i++) s = (s + i * 3) | 0;
  return s;
}
let t = 0;
for (let i = 0; i < 4; i++) t = (t + step(i + 1)) | 0;
globalThis.__entangled_out = t;
`;

function moduleOf(code: string) {
  const parsed = parseSync('entangled.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error('fixture does not parse');
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

describe('entangled canopy (V2-8c c-2)', () => {
  it('marks cold nodes and derives the final-hop key from R_target', () => {
    const compiled = compilePresetModule(moduleOf(SOURCE), { preset: 'hardened', seed: 3 });
    const rolled = applyRolling(compiled.program, {
      seed: 3,
      enabled: true,
      hotEngines: compiled.hotEngines ?? [],
    });
    const functions = rolled.functions.filter((fn) => fn.rootKey !== undefined);
    expect(functions.length).toBeGreaterThan(0);
    for (const fn of functions) {
      expect(fn.nodes?.some((node) => node.rolling === true)).toBe(true);
      for (const edge of fn.chaos ?? []) {
        if (edge.targetRoute === undefined) continue;
        const last = edge.hops[edge.hops.length - 1]!;
        expect(last.key).toBeDefined();
        const targetNode = edge.targetRoute >>> 16;
        const fnId = rolled.functions.indexOf(fn);
        expect((last.key! ^ edge.targetRoute) >>> 0).toBe(
          deriveSubSeed(3, `rk:${String(fnId)}:${String(targetNode)}`) >>> 0,
        );
      }
    }
  });

  it('changes the decoded opcode when the rolling key changes', () => {
    const physical = 0x5a;
    const original = physical ^ fetchMask(0x1111_1111, 0);
    const tampered = physical ^ fetchMask(0x2222_2222, 0);
    expect(original).not.toBe(tampered);
  });

  it('rejects a rolling node that keeps a plain MESH_JUMP', () => {
    const compiled = compilePresetModule(moduleOf(SOURCE), { preset: 'hardened', seed: 3 });
    const rolled = applyRolling(compiled.program, {
      seed: 3,
      enabled: true,
      hotEngines: compiled.hotEngines ?? [],
      ...(compiled.hotNodes === undefined ? {} : { hotNodes: compiled.hotNodes }),
    });
    const fn = rolled.functions.find((entry) =>
      entry.nodes?.some((node) => node.rolling === true),
    )!;
    const invalid = {
      ...rolled,
      functions: rolled.functions.map((entry) =>
        entry === fn
          ? {
              ...entry,
              nodes: entry.nodes!.map((node) =>
                node.rolling === true
                  ? { ...node, code: Uint16Array.from([Op.MESH_JUMP, 0, 0]) }
                  : node,
              ),
            }
          : entry,
      ),
    };
    expect(() => validateRollingProgram(invalid)).toThrow(/MESH_JUMP/);
  });

  it('runs hardened literal and packed bundles against the oracle', () => {
    const target = globalThis as Record<string, unknown>;
    target.__entangled_out = undefined;
    new Function(SOURCE)();
    const expected = target.__entangled_out;
    for (const packaging of ['literal', 'packed'] as const) {
      target.__entangled_out = undefined;
      const out = obfuscate(SOURCE, { preset: 'hardened', mode: 'full', seed: 3, packaging });
      new Function(out.code)();
      expect(target.__entangled_out).toBe(expected);
    }
  });
});
