import { parseSync } from 'oxc-parser';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { compileModule } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { obfuscate } from '../src/index.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';

/**
 * `M4.5` Lv.2 synthesis. Only `ADD_I32`/`SUB_I32`/`BIT_XOR` are synthesized;
 * the dispatcher stays static and a blocked `new Function` falls back to the
 * inline expressions.
 */

const CODE = `
  function mix(a, b) {
    let x = (a + b) | 0;
    x = x ^ a;
    x = (x - b) | 0;
    return x;
  }
  out = mix(123456789, 987654321);
`;

interface EmittedRunner {
  (id: number, args: unknown[], thisValue: unknown, env?: unknown): unknown;
  synthesisMode(): string;
}

function lower(code: string) {
  const parsed = parseSync('synthesis.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) {
    throw new Error(`fixture does not parse: ${parsed.errors[0]?.message}`);
  }
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function expectedOut(): number {
  const a = 123456789;
  const b = 987654321;
  let x = (a + b) | 0;
  x = x ^ a;
  x = (x - b) | 0;
  return x;
}

function factory(code: string): EmittedRunner {
  return (new Function(`${code}\nreturn __s_run;`) as () => EmittedRunner)();
}

function execute(runner: EmittedRunner, sandbox: Record<string, unknown>): unknown {
  runner(0, [], undefined, sandbox);
  return sandbox.out;
}

describe('runtime synthesis (M4.5)', () => {
  it('synthesizes the three arithmetic handlers once', () => {
    const program = compileModule(lower(CODE), { fuse: true });
    const code = emitStandaloneRuntime(program, {
      runtimeFnName: '__s_run',
      runtimeSynthesis: true,
      seed: 7,
    });
    expect(code.match(/new Function/g)).toHaveLength(1);
    expect(code).not.toContain('debugger');
    const runner = factory(code);
    expect(execute(runner, { out: undefined })).toBe(expectedOut());
    expect(runner.synthesisMode()).toBe('synthesized');
  });

  it('falls back to inline expressions when Function is blocked', () => {
    const program = compileModule(lower(CODE), { fuse: true });
    const code = emitStandaloneRuntime(program, {
      runtimeFnName: '__s_run',
      runtimeSynthesis: true,
      seed: 7,
    });
    const sandbox: Record<string, unknown> = { out: undefined, blocked: 0 };
    sandbox.Function = function blockedFunction(): never {
      sandbox.blocked = Number(sandbox.blocked) + 1;
      throw new EvalError('Function blocked');
    };
    const context = createContext(sandbox);
    const runner = runInContext(`${code}\n__s_run;`, context) as EmittedRunner;
    expect(runner.synthesisMode()).toBe('fallback-static');
    expect(execute(runner, sandbox)).toBe(expectedOut());
    expect(sandbox.blocked).toBe(1);
  });

  it('keeps the default output CSP-safe', () => {
    const program = compileModule(lower(CODE), { fuse: true });
    const code = emitStandaloneRuntime(program, { runtimeFnName: '__s_run', seed: 7 });
    expect(code).not.toContain('new Function');
    expect(code).not.toContain('eval(');
    expect(code).not.toContain('debugger');
    expect(code).not.toContain('_sy');
    expect(code).not.toContain('synthesisMode');
    const runner = factory(code);
    expect(execute(runner, { out: undefined })).toBe(expectedOut());
  });

  it('matches the static path across seeds and MBA variants', () => {
    const program = compileModule(lower(CODE), { fuse: true });
    for (const seed of [0, 1, 2, 3, 7]) {
      for (const handlerMba of [false, true]) {
        const base = { runtimeFnName: '__s_run', seed, handlerMba };
        const staticCode = emitStandaloneRuntime(program, base);
        const synthesized = emitStandaloneRuntime(program, {
          ...base,
          runtimeSynthesis: true,
        });
        expect(execute(factory(staticCode), { out: undefined })).toBe(expectedOut());
        expect(execute(factory(synthesized), { out: undefined })).toBe(expectedOut());
      }
    }
  });

  it('wires the profile through obfuscate and records the mode', () => {
    const result = obfuscate(CODE, {
      preset: 'balanced',
      mode: 'full',
      packaging: 'literal',
      runtimeSynthesis: true,
      seed: 3,
    });
    expect(result.metadata.profile.runtimeSynthesis).toBe(true);
    expect(result.code).toContain('new Function');
    const globals = globalThis as Record<string, unknown>;
    const previous = globals.out;
    try {
      globals.out = undefined;
      new Function(result.code)();
      expect(globals.out).toBe(expectedOut());
    } finally {
      if (previous === undefined) delete globals.out;
      else globals.out = previous;
    }

    const off = obfuscate(CODE, {
      preset: 'balanced',
      mode: 'full',
      packaging: 'literal',
      seed: 3,
    });
    expect(off.metadata.profile.runtimeSynthesis).toBe(false);
    expect(off.code).not.toContain('new Function');
  });
});
