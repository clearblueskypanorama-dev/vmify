import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { emitRegisterRuntime } from '../src/arch/register/emitter.js';
import { lowerProgram } from '../src/ir/lower.js';
import type { ModuleIR } from '../src/ir/types.js';
import type { PipelineRecipe } from '../src/pipeline/presets.js';
import { runRegisterPipeline } from '../src/pipeline/register.js';
import type { VmProgram } from '../src/runtime/types.js';

/**
 * `V2-6b` dispatch counters. Bench needs executed-instruction totals after
 * `runVm` is removed; counters stay opt-in so production bytes never carry them.
 */

const CODE = `
let s = 0;
for (let i = 0; i < 20000; i++) s = (s + i) | 0;
out = s;
`;

function lower(code: string): ModuleIR {
  const parsed = parseSync('counters.mjs', code, {
    sourceType: 'module',
    preserveParens: false,
  });
  if (parsed.errors.length > 0) throw new SyntaxError(parsed.errors[0]?.message);
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function compile(dynamicSuperops: boolean): VmProgram {
  const recipe: PipelineRecipe = {
    version: 'v2',
    nodeCount: 1,
    fuse: true,
    dynamicSuperops,
    slotPermutation: false,
    engines: false,
    chaos: false,
  };
  return runRegisterPipeline(lower(CODE), recipe, {
    seed: 1,
    nodeCount: 1,
  }).compilation.program;
}

interface CounterRunner {
  (id: number, args: readonly unknown[], thisVal: unknown, env: Record<string, unknown>): unknown;
  counters?: () => Uint32Array;
}

function emit(program: VmProgram, counters: boolean): CounterRunner {
  const code = emitRegisterRuntime(program, {
    runtimeFnName: '__counters',
    seed: 1,
    ...(counters ? { counters: true } : {}),
  });
  return new Function(`${code}\nreturn __counters;`)() as CounterRunner;
}

function total(runner: CounterRunner): number {
  const array = runner.counters?.();
  if (array === undefined) throw new Error('missing counters');
  let sum = 0;
  for (const count of array) sum += count;
  return sum;
}

describe('register dispatch counters (V2-6b)', () => {
  it('counts dispatches and reduces them with dynamic superops', () => {
    const on = emit(compile(true), true);
    const off = emit(compile(false), true);
    on(0, [], undefined, { out: undefined });
    off(0, [], undefined, { out: undefined });
    expect(total(on)).toBeGreaterThan(0);
    expect(total(on)).toBeLessThan(total(off) * 0.9);
  });

  it('keeps the counter array off by default and accumulates across runs', () => {
    const plain = emit(compile(true), false);
    expect(plain.counters).toBeUndefined();

    const runner = emit(compile(true), true);
    runner(0, [], undefined, { out: undefined });
    const first = total(runner);
    runner(0, [], undefined, { out: undefined });
    expect(total(runner)).toBe(first * 2);
  });
});
