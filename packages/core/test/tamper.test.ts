import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileMeshModule, type MeshCompileOptions } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';
import { runVm } from '../src/runtime/vm.js';
import type { TamperPolicy, VmProgram } from '../src/runtime/types.js';

/**
 * `M4.5` `INV-C1` responses. Only the digest is mutated, so the bytecode stays
 * executable and `degrade` can be observed through the returned value.
 */

const MESH: MeshCompileOptions = {
  nodeCount: 4,
  archetypes: true,
  engines: true,
  pi: true,
  integrity: true,
  seed: 1,
};

const SOURCE = `
  let s = 0;
  for (let i = 0; i < 12; i++) s = (s + i * 3) | 0;
  out = s;
`;

type EmittedRunner = (
  id: number,
  args: unknown[],
  thisValue: unknown,
  env?: unknown,
) => unknown;

function lower(code: string) {
  const parsed = parseSync('tamper.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) {
    throw new Error(`fixture does not parse: ${parsed.errors[0]?.message}`);
  }
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function tamperedProgram(): VmProgram {
  const program = compileMeshModule(lower(SOURCE), MESH);
  for (const fn of program.functions) {
    for (const node of fn.nodes ?? []) {
      if (node.digest === undefined) continue;
      (node as { digest?: number }).digest = (node.digest ^ 1) >>> 0;
      return program;
    }
  }
  throw new Error('fixture produced no digest chain');
}

function makeSandbox(): Record<string, unknown> {
  return { out: undefined };
}

function run(program: VmProgram, tamper: TamperPolicy = 'passive'): unknown {
  const sandbox = makeSandbox();
  runVm(program, 0, [], { globals: sandbox, tamper });
  return sandbox.out;
}

function emit(program: VmProgram, tamper: TamperPolicy = 'passive'): string {
  return emitStandaloneRuntime(program, { runtimeFnName: '__t_run', tamper });
}

function factory(code: string): EmittedRunner {
  return (new Function(`${code}\nreturn __t_run;`) as () => EmittedRunner)();
}

function tamperFirstDigest(code: string): string {
  const tampered = code.replace(/d:(\d+)/, (_, digest: string) => {
    return `d:${String((Number(digest) ^ 1) >>> 0)}`;
  });
  if (tampered === code) throw new Error('emitted program has no digest');
  return tampered;
}

function expectedOut(): number {
  let s = 0;
  for (let i = 0; i < 12; i++) s = (s + i * 3) | 0;
  return s;
}

describe('tamper responses (M4.5)', () => {
  it('keeps passive as a controlled RangeError', () => {
    expect(() => run(tamperedProgram())).toThrow(RangeError);
    expect(() => run(tamperedProgram(), 'passive')).toThrow(/integrity check failed/);
  });

  it('continues on degrade without caching the failure', () => {
    const program = tamperedProgram();
    expect(run(program, 'degrade')).toBe(expectedOut());
    // A degraded mismatch is not registered as verified, so passive still rejects.
    expect(() => run(program, 'passive')).toThrow(RangeError);
  });

  it('throws on trap', () => {
    expect(() => run(tamperedProgram(), 'trap')).toThrow(RangeError);
  });

  it('emits only the requested mismatch branch', () => {
    const program = compileMeshModule(lower(SOURCE), MESH);
    expect(emit(program, 'passive')).not.toContain('debugger');
    expect(emit(program, 'degrade')).not.toContain('debugger');
    expect(emit(program, 'trap')).toContain('debugger;');
    expect(emitStandaloneRuntime(program, { runtimeFnName: '__t_run' })).not.toContain(
      'debugger',
    );
  });

  it('rejects a tampered emitted digest under passive', () => {
    const program = compileMeshModule(lower(SOURCE), MESH);
    const runner = factory(tamperFirstDigest(emit(program, 'passive')));
    const sandbox = makeSandbox();
    expect(() => runner(0, [], undefined, sandbox)).toThrow(RangeError);
  });

  it('runs a tampered emitted digest under degrade', () => {
    const program = compileMeshModule(lower(SOURCE), MESH);
    const runner = factory(tamperFirstDigest(emit(program, 'degrade')));
    const sandbox = makeSandbox();
    runner(0, [], undefined, sandbox);
    expect(sandbox.out).toBe(expectedOut());
  });

  it('trips the debugger branch then throws under trap', () => {
    const program = compileMeshModule(lower(SOURCE), MESH);
    const runner = factory(tamperFirstDigest(emit(program, 'trap')));
    expect(() => runner(0, [], undefined, makeSandbox())).toThrow(RangeError);
  });
});
