import { createContext, runInContext } from 'node:vm';
import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileRegisterModule } from '../src/arch/register/compiler.js';
import { emitRegisterRuntime, type RegisterEmitOptions } from '../src/arch/register/emitter.js';
import { handlerMbaPlugin } from '../src/features/handler-mba/index.js';
import { runtimeSynthesisPlugin } from '../src/features/runtime-synthesis/index.js';
import { partitionModule } from '../src/graph/partition.js';
import { lowerProgram } from '../src/ir/lower.js';
import type { ModuleIR } from '../src/ir/types.js';
import { buildEngineMaps } from '../src/isa/maps.js';
import { remapProgramOpcodes } from '../src/isa/remap.js';
import type { BundleArtifact, RuntimeHooks } from '../src/pipeline/types.js';
import { analyzeProgram } from '../src/runtime/analysis.js';
import type { VmProgram } from '../src/runtime/types.js';

/**
 * `V2-5a` handler shaping. These tests keep the v2 emitter's three new options
 * isolated from mesh/runtime lifecycle so a failure points at the arm shape.
 */

const SEED = 11;

const ARITH = `
  function calc(a, b) {
    let x = (a + b) | 0;
    let y = (x - b) | 0;
    let z = x ^ y;
    let m = (x * z) | 0;
    return [x, y, z, m];
  }
  out = [
    calc(5, 7),
    calc(-0, 0),
    calc(1.6, 1.9),
    calc(NaN, 1),
    calc(2 ** 31, -1),
    calc("10", 2),
    calc({ valueOf: () => 7 }, 3),
  ];
`;

const BIGINT = `
  function calc(a, b) {
    return (a + b) | 0;
  }
  try {
    calc(1n, 2n);
    out = "no-throw";
  } catch (e) {
    out = e && e.name === 'TypeError';
  }
`;

function lower(code: string): ModuleIR {
  const parsed = parseSync('shapes.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error(parsed.errors[0]?.message);
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function compile(code: string, engines = false): VmProgram {
  const graph = partitionModule(lower(code), { seed: SEED, nodeCount: 1 });
  return compileRegisterModule(graph, {
    seed: SEED,
    fuse: true,
    dynamicSuperops: false,
    engines,
  }).program;
}

interface Runner {
  (
    id: number,
    args: readonly unknown[],
    thisValue?: unknown,
    env?: Record<string, unknown>,
  ): unknown;
  synthesisMode?: () => string;
}

function runtimeOf(source: string): Runner {
  return new Function(`${source}\nreturn __run;`)() as Runner;
}

type TestEmitOptions = Omit<RegisterEmitOptions, 'runtimeFnName' | 'seed' | 'hooks'> & {
  readonly seed?: number;
  readonly handlerMba?: boolean;
  readonly runtimeSynthesis?: boolean;
};

function emit(program: VmProgram, options: TestEmitOptions = {}): string {
  const { handlerMba, runtimeSynthesis, seed = SEED, ...rest } = options;
  const artifact: BundleArtifact = {
    nodes: [],
    superops: program.superops ?? [],
    metadata: new Map(),
    program,
  };
  const hooks: RuntimeHooks[] = [];
  if (handlerMba === true) {
    hooks.push(handlerMbaPlugin({ seed }).createRuntimeHooks!({ seed }, artifact));
  }
  if (runtimeSynthesis === true) {
    const synthesisOptions = { seed, handlerMba: handlerMba === true };
    hooks.push(
      runtimeSynthesisPlugin(synthesisOptions).createRuntimeHooks!(
        synthesisOptions,
        artifact,
      ),
    );
  }
  return emitRegisterRuntime(program, {
    runtimeFnName: '__run',
    seed,
    ...rest,
    ...(hooks.length === 0 ? {} : { hooks }),
  });
}

function sandbox(): Record<string, unknown> {
  const box = Object.create(globalThis) as Record<string, unknown>;
  box.out = undefined;
  return box;
}

async function runEmitted(
  program: VmProgram,
  options: TestEmitOptions,
): Promise<{ readonly out: unknown; readonly runner: Runner }> {
  const runner = runtimeOf(emit(program, options));
  const box = sandbox();
  await runner(0, [], undefined, box);
  return { out: box.out, runner };
}

describe('register handler MBA (V2-5a)', () => {
  it('keeps ADD/SUB/XOR bit-identical on edges and coercions', async () => {
    const program = compile(ARITH);
    const plain = await runEmitted(program, {});
    for (const seed of [0, 1, 2, 3, 7]) {
      const shaped = await runEmitted(program, { handlerMba: true, seed });
      expect(shaped.out).toEqual(plain.out);
    }
    const bigint = compile(BIGINT);
    const plainBigint = await runEmitted(bigint, {});
    const mbaBigint = await runEmitted(bigint, { handlerMba: true, seed: 1 });
    expect(mbaBigint.out).toBe(plainBigint.out);
  });

  it('changes the emitted expression only when the flag is on', () => {
    const program = compile(ARITH);
    const plain = emit(program);
    const mba = emit(program, { handlerMba: true });
    expect(mba).not.toBe(plain);
    expect(emit(program, { handlerMba: true })).toBe(mba);
    expect(emit(program, { seed: 3, handlerMba: true })).not.toBe(mba);
  });
});

describe('register merged handlers (V2-5a)', () => {
  it('shares one case body across same-signature arms', async () => {
    const program = compile(ARITH, true);
    const source = emit(program, {
      mergedHandlers: true,
    });
    expect(source).toMatch(/case \d+:\s*case \d+:/);

    const runner = runtimeOf(source);
    const box = sandbox();
    await runner(0, [], undefined, box);
    const plain = await runEmitted(program, {});
    expect(box.out).toEqual(plain.out);
  });

  it('keeps merged output deterministic per seed', () => {
    const program = compile(ARITH, true);
    const base = { mergedHandlers: true };
    expect(emit(program, base)).toBe(emit(program, base));
  });

  it('merges Int32 arms with MBA intact', async () => {
    const program = compile(ARITH, true);
    const source = emit(program, {
      mergedHandlers: true,
      handlerMba: true,
    });
    expect(source).toMatch(/case \d+:\s*case \d+:/);
    const runner = runtimeOf(source);
    const box = sandbox();
    await runner(0, [], undefined, box);
    const plain = await runEmitted(program, {});
    expect(box.out).toEqual(plain.out);
  });

  it('keeps merged physical labels aligned with the ISA map', async () => {
    const logical = compile(ARITH, true);
    const analysis = analyzeProgram(logical);
    const maps = buildEngineMaps(SEED);
    const physical = remapProgramOpcodes(logical, maps);
    const source = emit(physical, {
      analysis,
      maps,
      mergedHandlers: true,
      handlerMba: true,
    });
    expect(source).toMatch(/case \d+:\s*case \d+:/);

    const box = sandbox();
    await runtimeOf(source)(0, [], undefined, box);
    const logicalPlain = await runEmitted(logical, {});
    expect(box.out).toEqual(logicalPlain.out);
  });
});

describe('register Lv.2 synthesis (V2-5a)', () => {
  it('synthesizes the three arithmetic handlers once', async () => {
    const program = compile(ARITH);
    const { out, runner } = await runEmitted(program, { runtimeSynthesis: true });
    const plain = await runEmitted(program, {});
    expect(out).toEqual(plain.out);
    expect(runner.synthesisMode?.()).toBe('synthesized');
  });

  it('falls back to inline expressions when Function is blocked', async () => {
    const program = compile(ARITH);
    const source = emit(program, {
      runtimeSynthesis: true,
    });
    expect(source.match(/new Function/g)).toHaveLength(1);
    const box = sandbox();
    let blocked = 0;
    box.Function = function blockedFunction(): never {
      blocked += 1;
      throw new EvalError('Function blocked');
    };
    const context = createContext(box);
    const runner = runInContext(`${source}\n__run;`, context) as Runner;
    await runner(0, [], undefined, box);
    expect(runner.synthesisMode?.()).toBe('fallback-static');
    expect(blocked).toBe(1);
    const plain = await runEmitted(program, {});
    expect(box.out).toEqual(plain.out);
  });

  it('keeps the default output CSP-safe', () => {
    const program = compile(ARITH);
    const source = emit(program);
    expect(source).not.toContain('new Function');
    expect(source).not.toContain('eval(');
    expect(source).not.toContain('synthesisMode');
    expect(source).not.toContain('_$sy');
  });

  it('matches the static path across seeds and MBA variants', async () => {
    const program = compile(ARITH);
    for (const seed of [0, 1, 2, 7]) {
      for (const handlerMba of [false, true]) {
        const staticRun = await runEmitted(program, { seed, handlerMba });
        const synthesized = await runEmitted(program, {
          seed,
          handlerMba,
          runtimeSynthesis: true,
        });
        expect(synthesized.out).toEqual(staticRun.out);
      }
    }
  });
});
