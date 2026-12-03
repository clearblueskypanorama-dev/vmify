import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileMeshModule, compileModule } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { Op } from '../src/isa/spec.js';
import { buildOpcodeArmMap } from '../src/runtime/emit/cases.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';
import { detectRuntimeFeatures } from '../src/runtime/features.js';
import { collectUsedOpcodes, usedOpcodesOfCode } from '../src/runtime/used.js';
import type { VmProgram } from '../src/runtime/types.js';

const SETTINGS = {
  archetypes: true,
  nodeCount: 4,
  engines: true,
  pi: true,
  integrity: true,
  seed: 0x2222,
} as const;

function lowerModule(code: string) {
  const parsed = parseSync('case.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error('fixture does not parse');
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function compile(code: string): VmProgram {
  return compileMeshModule(lowerModule(code), SETTINGS);
}

/** Extracts the `case N:` set owned by one emitted engine block. */
function engineOpcodes(code: string, engine: number): Set<number> {
  const marker = `_z === ${String(engine)}) {`;
  const start = code.indexOf(marker);
  if (start < 0) return new Set();
  const end = code.indexOf('\n          }\n', start);
  const block = code.slice(start, end < 0 ? undefined : end);
  const opcodes = new Set<number>();
  for (const match of block.matchAll(/case (\d+):/g)) opcodes.add(Number(match[1]));
  return opcodes;
}

const SPLIT = `
function fold(n) {
  let s = 0;
  for (let i = 0; i < n; i++) s = (s + i * 3) | 0;
  return s;
}
function read(o) {
  return o.a + o.b;
}
globalThis.__mesh_engine_out = fold(8) + read({ a: 2, b: 3 });
`;

describe('per-archetype engines (M2.2)', () => {
  it('gives every node an engine that covers its used opcodes', () => {
    const program = compile(SPLIT);
    const emitted = emitStandaloneRuntime(program, { runtimeFnName: '__engine_run' });
    expect(emitted).toContain('_z === ');
    for (const fn of program.functions) {
      if (fn.nodes === undefined) continue;
      for (const node of fn.nodes) {
        const engine = node.engine ?? 0;
        const arms = engineOpcodes(emitted, engine);
        const used = usedOpcodesOfCode(node.code);
        for (const opcode of used) {
          expect(arms.has(opcode), `engine ${String(engine)} missing opcode ${String(opcode)}`).toBe(
            true,
          );
        }
      }
    }
  });

  it('separates property handlers from a pure compute engine', () => {
    const program = compile(SPLIT);
    const emitted = emitStandaloneRuntime(program, { runtimeFnName: '__engine_run' });
    const usedOf = (fn: VmProgram['functions'][number]): Set<number> => {
      const used = new Set<number>();
      if (fn.nodes !== undefined) for (const node of fn.nodes) usedOpcodesOfCode(node.code, used);
      else usedOpcodesOfCode(fn.code, used);
      return used;
    };
    const dataFn = program.functions.find((fn) => usedOf(fn).has(Op.GET_PROP));
    const computeFn = program.functions.find((fn) => {
      const used = usedOf(fn);
      return used.has(Op.MUL_ANY) && !used.has(Op.GET_PROP) && !used.has(Op.CALL);
    });
    expect(dataFn).toBeDefined();
    expect(computeFn).toBeDefined();
    const engineOf = (fn: VmProgram['functions'][number]): number =>
      fn.nodes?.[0]?.engine ?? fn.engine ?? 0;
    expect(engineOf(computeFn!)).not.toBe(engineOf(dataFn!));
    const compute = engineOpcodes(emitted, engineOf(computeFn!));
    expect(compute.has(Op.GET_PROP)).toBe(false);
  });

  it('keeps the fast path on the unified switch', () => {
    const program = compileModule(lowerModule(SPLIT));
    const emitted = emitStandaloneRuntime(program, { runtimeFnName: '__flat_run' });
    expect(emitted).not.toContain('_z === ');
    expect(emitted).not.toContain('y:[');
    expect(emitted).not.toContain('_vf');
  });

  it('treeshakes an engine down to reachable opcodes only', () => {
    const program = compile(SPLIT);
    const emitted = emitStandaloneRuntime(program, { runtimeFnName: '__engine_run' });
    const used = collectUsedOpcodes(program);
    const features = detectRuntimeFeatures(program, used);
    const arms = buildOpcodeArmMap(features);
    for (let engine = 0; engine < 4; engine++) {
      const emittedOps = engineOpcodes(emitted, engine);
      for (const opcode of emittedOps) expect(arms.has(opcode)).toBe(true);
    }
  });
});
