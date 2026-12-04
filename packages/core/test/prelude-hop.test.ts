import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileMeshModule, type MeshCompileOptions } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { obfuscate } from '../src/index.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';
import { runVm } from '../src/runtime/vm.js';
import type { AsyncHopPolicy, VmProgram } from '../src/runtime/types.js';

/**
 * `M4.5` prelude-hop exception: with `allowPreludeHop`, an async frame may cross
 * a mesh boundary before its first `AWAIT`. Every other hop rule is unchanged.
 */

const MESH: MeshCompileOptions = {
  nodeCount: 4,
  archetypes: true,
  engines: true,
  pi: true,
  integrity: true,
  seed: 1,
};

const BEFORE_AWAIT = `
  async function f(x) {
    let s = 0;
    for (let i = 0; i < 10; i++) { if (i === x) s += i; }
    await null;
    return s;
  }
  __done = f(2);
`;

type EmittedRunner = (
  id: number,
  args: unknown[],
  thisValue: unknown,
  env?: unknown,
) => unknown;

function lower(code: string) {
  const parsed = parseSync('prelude.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) {
    throw new Error(`fixture does not parse: ${parsed.errors[0]?.message}`);
  }
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function makeSandbox(): Record<string, unknown> {
  return { __done: undefined };
}

async function nativeValue(code: string): Promise<unknown> {
  const sandbox = makeSandbox();
  const run = new Function('__sandbox', `with (__sandbox) { ${code} }`);
  run(sandbox);
  return sandbox.__done;
}

async function runProgram(
  program: VmProgram,
  hops: AsyncHopPolicy,
  onHop: () => void,
): Promise<unknown> {
  const sandbox = makeSandbox();
  runVm(program, 0, [], {
    globals: sandbox,
    asyncHops: hops,
    onAsyncHop: onHop,
  });
  return sandbox.__done;
}

function emit(program: VmProgram, hops: AsyncHopPolicy): string {
  return emitStandaloneRuntime(program, {
    runtimeFnName: '__p_run',
    asyncHops: hops,
  });
}

describe('async prelude hops (M4.5)', () => {
  it('does not hop before the first await by default', async () => {
    const program = compileMeshModule(lower(BEFORE_AWAIT), MESH);
    let hops = 0;
    const value = await runProgram(program, { budget: 8, seed: 1 }, () => {
      hops++;
    });
    expect(value).toBe(await nativeValue(BEFORE_AWAIT));
    expect(hops).toBe(0);
  });

  it('hops before the first await when opted in', async () => {
    const program = compileMeshModule(lower(BEFORE_AWAIT), MESH);
    let hops = 0;
    const value = await runProgram(
      program,
      { budget: 8, seed: 1, allowPrelude: true },
      () => {
        hops++;
      },
    );
    expect(value).toBe(await nativeValue(BEFORE_AWAIT));
    expect(hops).toBeGreaterThan(0);
  });

  it('relaxes only the awaited gate in the emitted guard', () => {
    const program = compileMeshModule(lower(BEFORE_AWAIT), MESH);
    const off = emit(program, { budget: 8, seed: 1 });
    const on = emit(program, { budget: 8, seed: 1, allowPrelude: true });
    expect(off).toContain('f.fn.a && f.aw && f.hc <');
    expect(on).toContain('f.fn.a && f.hc <');
    expect(on).not.toContain('f.fn.a && f.aw && f.hc <');
  });

  it('keeps runVm and standalone values equal', async () => {
    const program = compileMeshModule(lower(BEFORE_AWAIT), MESH);
    const runner = (new Function(`${emit(program, { budget: 8, seed: 1, allowPrelude: true })}\nreturn __p_run;`) as () => EmittedRunner)();
    const sandbox = makeSandbox();
    runner(0, [], undefined, sandbox);
    const emitted = await sandbox.__done;
    const vm = await runProgram(
      program,
      { budget: 8, seed: 1, allowPrelude: true },
      () => undefined,
    );
    expect(emitted).toBe(vm);
  });

  it('wires the profile and requires async mesh hopping', async () => {
    const result = obfuscate(BEFORE_AWAIT, {
      preset: 'hardened',
      mode: 'full',
      packaging: 'literal',
      allowPreludeHop: true,
      seed: 1,
    });
    expect(result.metadata.profile.allowPreludeHop).toBe(true);
    expect(result.code).toContain('f.fn.a && f.hc <');

    const globals = globalThis as Record<string, unknown>;
    const previous = globals.__done;
    try {
      globals.__done = undefined;
      new Function(result.code)();
      expect(await globals.__done).toBe(await nativeValue(BEFORE_AWAIT));
    } finally {
      if (previous === undefined) delete globals.__done;
      else globals.__done = previous;
    }

    expect(() =>
      obfuscate(BEFORE_AWAIT, { preset: 'balanced', allowPreludeHop: true }),
    ).toThrow(/asyncMeshHopping/);
  });
});
