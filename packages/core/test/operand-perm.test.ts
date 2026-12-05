import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { emitRegisterRuntime } from '../src/arch/register/emitter.js';
import { validateRegisterProgram } from '../src/arch/register/validator.js';
import { analyzeProgram } from '../src/runtime/analysis.js';
import { buildEngineMaps } from '../src/isa/maps.js';
import { remapProgramOpcodes } from '../src/isa/remap.js';
import { instructionSize } from '../src/isa/spec.js';
import { lowerProgram } from '../src/ir/lower.js';
import { runOracle } from '../src/ir/oracle.js';
import type { ModuleIR } from '../src/ir/types.js';
import { dynamicSuperopsPlugin, runRegisterPipeline } from '../src/pipeline/register.js';
import type { PipelineRecipe } from '../src/pipeline/presets.js';
import type { VmFunction, VmProgram } from '../src/runtime/types.js';

const SEED = 13;
const RECIPE: PipelineRecipe = {
  version: 'v2',
  nodeCount: 3,
  fuse: true,
  dynamicSuperops: false,
};

const CORPUS = [
  'let s = 0; for (let i = 0; i < 8; i++) s = (s + i) | 0; out = s;',
  `function counter() { let n = 0; return () => ++n; }
class Box { constructor(v) { this.v = v; } read() { return this.v; } }
const c = counter();
for (let i = 0; i < 3; i++) c();
out = c() + new Box(7).read();`,
  `const obj = { a: 1, b: 2 };
obj.a = obj.b + 3;
function add(x, y) { return x + y; }
let s = '';
for (let i = 0; i < 4; i++) { if (i < 2) s += 'x'; else s += 'y'; }
out = add(obj.a, s.length) + /a(b)c/.exec('zabc')[1].length;`,
] as const;

function lower(code: string): ModuleIR {
  const parsed = parseSync('perm.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error(parsed.errors[0]?.message);
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function compile(code: string, seed = SEED) {
  const module = lower(code);
  const pipeline = runRegisterPipeline(module, RECIPE, {
    seed,
    nodeCount: 3,
    slotPermutation: true,
    engines: true,
    plugins: [dynamicSuperopsPlugin()],
  });
  const logical = pipeline.compilation.program;
  expect(validateRegisterProgram(logical)).toEqual([]);
  return { module, logical, analysis: analyzeProgram(logical) };
}

function sandbox(): Record<string, unknown> {
  const box = Object.create(globalThis) as Record<string, unknown>;
  box.out = undefined;
  return box;
}

function flush(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function runtimeOf(source: string): (
  id: number,
  args: readonly unknown[],
  thisValue?: unknown,
  env?: Record<string, unknown>,
) => unknown {
  return new Function(`${source}\nreturn __run;`)() as (
    id: number,
    args: readonly unknown[],
    thisValue?: unknown,
    env?: Record<string, unknown>,
  ) => unknown;
}

function nodesOf(fn: VmFunction): readonly { readonly code: Uint16Array }[] {
  return fn.nodes ?? [{ code: fn.code }];
}

function instructions(
  program: VmProgram,
): { fnId: number; node: number; pc: number; op: number; size: number }[] {
  const out: { fnId: number; node: number; pc: number; op: number; size: number }[] = [];
  for (const fn of program.functions) {
    for (const [nodeIndex, node] of nodesOf(fn).entries()) {
      const code = node.code;
      let pc = 0;
      while (pc < code.length) {
        const op = code[pc]!;
        const size = instructionSize(op, program.superops);
        out.push({ fnId: fn.fnId, node: nodeIndex, pc, op, size });
        pc += size;
      }
    }
  }
  return out;
}

describe('operand permutation (V2-8b-1)', () => {
  it('leaves operands in place when the permutation is off', () => {
    const maps = buildEngineMaps(SEED);
    const { logical } = compile(CORPUS[0]);
    const physical = remapProgramOpcodes(logical, maps);
    for (const entry of instructions(logical)) {
      const logicalCode = nodesOf(logical.functions.find((fn) => fn.fnId === entry.fnId)!)[
        entry.node
      ]!.code;
      const physicalCode = nodesOf(physical.functions.find((fn) => fn.fnId === entry.fnId)!)[
        entry.node
      ]!.code;
      for (let operand = 0; operand < entry.size - 1; operand++) {
        expect(physicalCode[entry.pc + 1 + operand]).toBe(logicalCode[entry.pc + 1 + operand]);
      }
    }
  });

  it('moves operand words to the physical slot without changing anything else', () => {
    const maps = buildEngineMaps(SEED, { operandPermutation: true, mergedHandlers: true });
    const perm = maps[0]!.operandPerm;
    const { logical } = compile(CORPUS[0]);
    const physical = remapProgramOpcodes(logical, maps);

    const logicalInstrs = instructions(logical);
    expect(logicalInstrs.length).toBeGreaterThan(0);

    let cycles = 0;
    for (const entry of logicalInstrs) {
      const logicalCode = nodesOf(logical.functions.find((fn) => fn.fnId === entry.fnId)!)[
        entry.node
      ]!.code;
      const physicalCode = nodesOf(physical.functions.find((fn) => fn.fnId === entry.fnId)!)[
        entry.node
      ]!.code;
      const engine =
        logical.functions.find((fn) => fn.fnId === entry.fnId)!.nodes?.[entry.node]?.engine ?? 0;
      expect(physicalCode[entry.pc]).toBe(maps[engine]!.enc[entry.op]);

      const slots = perm[entry.op] ?? [];
      const arity = entry.size - 1;
      for (let operand = 0; operand < arity; operand++) {
        const target = slots[operand] ?? operand;
        expect(physicalCode[entry.pc + 1 + target]).toBe(logicalCode[entry.pc + 1 + operand]);
      }
      if (arity >= 3 && slots.some((slot, operand) => slot !== operand)) cycles++;
    }
    expect(cycles).toBeGreaterThan(0);
  });

  it('shares one permutation table across engines', () => {
    const maps = buildEngineMaps(SEED, { operandPermutation: true, mergedHandlers: true });
    for (const map of maps) expect(map.operandPerm).toBe(maps[0]!.operandPerm);
  });

  for (const mergedHandlers of [false, true] as const) {
    for (const [fixtureIndex, code] of CORPUS.entries()) {
      it(`matches the oracle with mergedHandlers=${String(mergedHandlers)} (fixture ${String(fixtureIndex)})`, async () => {
        const { module, logical, analysis } = compile(code);
        const maps = buildEngineMaps(SEED, { operandPermutation: true, mergedHandlers });
        const physical = remapProgramOpcodes(logical, maps);
        const source = emitRegisterRuntime(physical, {
          runtimeFnName: '__run',
          analysis,
          maps,
          seed: SEED,
          ...(mergedHandlers ? { mergedHandlers: true } : {}),
        });

        const oracleBox = sandbox();
        const oracleValue = await runOracle(module, 0, [], { globals: oracleBox });
        await flush();
        const emitBox = sandbox();
        expect(await runtimeOf(source)(0, [], undefined, emitBox)).toBe(oracleValue);
        expect(emitBox.out).toBe(oracleBox.out);
      });
    }
  }

  it('is deterministic per seed and changes the layout across seeds', () => {
    const { logical } = compile(CORPUS[2]);
    const first = remapProgramOpcodes(
      logical,
      buildEngineMaps(SEED, { operandPermutation: true, mergedHandlers: true }),
    );
    const second = remapProgramOpcodes(
      logical,
      buildEngineMaps(SEED, { operandPermutation: true, mergedHandlers: true }),
    );
    const other = remapProgramOpcodes(
      logical,
      buildEngineMaps(SEED + 1, { operandPermutation: true, mergedHandlers: true }),
    );
    const words = (program: VmProgram): string[] =>
      program.functions.flatMap((fn) => nodesOf(fn).map((node) => Array.from(node.code).join(',')));
    expect(words(second)).toEqual(words(first));
    expect(words(other)).not.toEqual(words(first));
  });
});
