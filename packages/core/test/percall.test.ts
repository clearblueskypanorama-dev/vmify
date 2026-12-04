import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileMeshModule, type MeshCompileOptions } from '../src/backends/register.js';
import { obfuscate } from '../src/index.js';
import { lowerProgram } from '../src/ir/lower.js';
import { deriveSubSeed } from '../src/mutation/seed.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';
import { blindProgramConstants } from '../src/runtime/percall.js';
import { runVm } from '../src/runtime/vm.js';
import type {
  PerCallPolicy,
  PerCallStats,
  VmProgram,
} from '../src/runtime/types.js';

/**
 * `M4.4` per-call string decoding. Blinded constants stay as masked records;
 * each call materializes plaintext in a frame LUT and wipes it on exit.
 */

const MESH: MeshCompileOptions = {
  nodeCount: 1,
  archetypes: true,
  engines: true,
  pi: true,
  integrity: true,
  seed: 1,
};

const POLICY: PerCallPolicy = {
  epochKey: deriveSubSeed(1, 'percall'),
  mode: 'utf16',
};

function lower(code: string) {
  const parsed = parseSync('percall.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) {
    throw new Error(`fixture does not parse: ${parsed.errors[0]?.message}`);
  }
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function compile(code: string): VmProgram {
  return compileMeshModule(lower(code), MESH);
}

function freshStats(): PerCallStats {
  return { calls: 0, decodes: 0, bytes: 0, refCount: 0, activeLuts: 0, wipes: 0 };
}

function makeSandbox(): Record<string, unknown> {
  const sandbox = Object.create(globalThis) as Record<string, unknown>;
  sandbox.out = undefined;
  sandbox.__done = undefined;
  return sandbox;
}

function nativeOutcome(code: string): unknown {
  const sandbox = makeSandbox();
  const run = new Function('__sandbox', `with (__sandbox) { ${code} }`);
  run(sandbox);
  return sandbox.out;
}

interface EmittedRunner {
  (id: number, args: unknown[], thisValue: unknown, env?: unknown): unknown;
  perCallStats: () => PerCallStats;
}

function emit(program: VmProgram, policy: PerCallPolicy): EmittedRunner {
  const code = emitStandaloneRuntime(program, {
    runtimeFnName: '__pc_run',
    stringBlinding: policy.mode,
    perCall: policy,
  });
  const factory = new Function(`${code}\nreturn __pc_run;`) as () => EmittedRunner;
  return factory();
}

function run(program: VmProgram, globals = makeSandbox()) {
  const stats = freshStats();
  const blinded = blindProgramConstants(program, 1, POLICY.mode);
  runVm(blinded, 0, [], { globals, perCall: POLICY, perCallStats: stats });
  return { globals, stats, blinded };
}

const GREET = `
  function greet(name) {
    const prefix = "hello-";
    return prefix + name + "-" + prefix;
  }
  out = greet("world");
`;

describe('per-call decoding (M4.4)', () => {
  it('keeps values identical to native while decoding lazily', () => {
    const { globals, stats } = run(compile(GREET));
    expect(globals.out).toBe(nativeOutcome(GREET));
    expect(stats.calls).toBeGreaterThan(0);
    expect(stats.decodes).toBeGreaterThan(0);
    expect(stats.bytes).toBeGreaterThan(0);
    expect(stats.refCount).toBe(0);
    expect(stats.activeLuts).toBe(0);
    expect(stats.wipes).toBeGreaterThan(0);
  });

  it('decodes one string once per frame and again for the next call', () => {
    const code = `
      function first() { const s = "same"; return s + s; }
      function second() { const s = "same"; return s.length; }
      out = first() + second();
    `;
    const { stats } = run(compile(code));
    // One shared "same" const per call, plus the "length" property key and the
    // module's "out" global: 1 + 1 + 2 = 4 decodes, with "same" decoded twice
    // because each call owns a fresh LUT.
    expect(stats.decodes).toBe(4);
    expect(stats.calls).toBe(3);
  });

  it('reuses a decoded value for repeated access in one call', () => {
    const code = `
      function f() { const s = "repeat"; return s + s + s; }
      out = f();
    `;
    const { stats } = run(compile(code));
    // "repeat" is decoded once for the call; the module adds one "out" decode.
    expect(stats.decodes).toBe(2);
  });

  it('wipes the LUT after an exception unwinds the frame', () => {
    const code = `
      function boom() {
        const s = "boom-string";
        throw new Error(s);
      }
      try { boom(); } catch (e) { out = e.message; }
    `;
    const { globals, stats } = run(compile(code));
    expect(globals.out).toBe('boom-string');
    expect(stats.refCount).toBe(0);
    expect(stats.activeLuts).toBe(0);
    expect(stats.wipes).toBeGreaterThan(0);
  });

  it('keeps a suspended async frame counted until it settles', async () => {
    const code = `
      async function hold() {
        const s = "await-string";
        await Promise.resolve();
        return s.length;
      }
      __done = hold();
    `;
    const sandbox = makeSandbox();
    const stats = freshStats();
    const blinded = blindProgramConstants(compile(code), 1, POLICY.mode);
    runVm(blinded, 0, [], { globals: sandbox, perCall: POLICY, perCallStats: stats });
    expect(stats.refCount).toBeGreaterThan(0);
    expect(await sandbox.__done).toBe(12);
    expect(stats.refCount).toBe(0);
    expect(stats.activeLuts).toBe(0);
  });

  it('matches the standalone emitter output and accounting', () => {
    const program = compile(GREET);
    const vm = run(program);
    const runner = emit(program, POLICY);
    const sandbox = makeSandbox();
    runner(0, [], undefined, sandbox);
    const emitted = runner.perCallStats();
    expect(sandbox.out).toBe(vm.globals.out);
    expect(emitted.calls).toBe(vm.stats.calls);
    expect(emitted.decodes).toBe(vm.stats.decodes);
    expect(emitted.bytes).toBe(vm.stats.bytes);
    expect(emitted.refCount).toBe(0);
    expect(emitted.activeLuts).toBe(0);
  });

  it('round-trips wtf8 records including a lone surrogate', () => {
    const code = `
      function f() { const s = "\\u{1F600}-\\uD800"; return s.length + s.charCodeAt(3); }
      out = f();
    `;
    const policy: PerCallPolicy = { ...POLICY, mode: 'wtf8' };
    const sandbox = makeSandbox();
    const stats = freshStats();
    const blinded = blindProgramConstants(compile(code), 1, 'wtf8');
    runVm(blinded, 0, [], {
      globals: sandbox,
      perCall: policy,
      perCallStats: stats,
    });
    expect(sandbox.out).toBe(nativeOutcome(code));
    expect(stats.refCount).toBe(0);

    const runner = (() => {
      const emitted = emitStandaloneRuntime(compile(code), {
        runtimeFnName: '__pc_run',
        stringBlinding: 'wtf8',
        perCall: policy,
      });
      return (new Function(`${emitted}\nreturn __pc_run;`) as () => EmittedRunner)();
    })();
    const direct = makeSandbox();
    runner(0, [], undefined, direct);
    expect(direct.out).toBe(nativeOutcome(code));
  });

  it('keeps node-local LUTs correct across mesh transitions', () => {
    const code = `
      function sum(n) {
        if (n <= 0) return 0;
        const tag = "n";
        return sum(n - 1) + tag.length;
      }
      out = sum(20);
    `;
    const program = compileMeshModule(lower(code), { ...MESH, nodeCount: 4 });
    const { globals, stats } = run(program);
    expect(globals.out).toBe(nativeOutcome(code));
    expect(stats.decodes).toBeGreaterThan(0);
    expect(stats.refCount).toBe(0);
    expect(stats.activeLuts).toBe(0);
  });

  it('clears the epoch when an entry throw escapes runVm', () => {
    const code = `
      function boom() { const s = "escaping"; throw new Error(s); }
      boom();
    `;
    const sandbox = makeSandbox();
    const stats = freshStats();
    const blinded = blindProgramConstants(compile(code), 1, POLICY.mode);
    expect(() =>
      runVm(blinded, 0, [], { globals: sandbox, perCall: POLICY, perCallStats: stats }),
    ).toThrow('escaping');
    expect(stats.refCount).toBe(0);
    expect(stats.activeLuts).toBe(0);
  });

  it('decodes lazily in a packed opt-in bundle', async () => {
    const source = `globalThis.__pc_packed = "packed-" + "string";`;
    const result = obfuscate(source, {
      preset: 'balanced',
      mode: 'full',
      seed: 1,
      profile: { perCallDecode: true },
    });
    expect(result.metadata.profile.perCallDecode).toBe(true);
    const url = `data:text/javascript;base64,${Buffer.from(result.code, 'utf8').toString('base64')}`;
    try {
      await import(url);
      expect((globalThis as { __pc_packed?: unknown }).__pc_packed).toBe('packed-string');
    } finally {
      delete (globalThis as { __pc_packed?: unknown }).__pc_packed;
    }
  });

  it('leaves the emitted runtime unchanged when per-call decoding is off', () => {
    const program = compile(GREET);
    const off = emitStandaloneRuntime(program, {
      runtimeFnName: '__pc_run',
      stringBlinding: 'utf16',
    });
    expect(off).not.toContain('_ck');
    expect(off).not.toContain('perCallStats');
    const sandbox = makeSandbox();
    const factory = new Function(`${off}\nreturn __pc_run;`) as () => (
      id: number,
      args: unknown[],
      thisValue: unknown,
      env?: unknown,
    ) => unknown;
    factory()(0, [], undefined, sandbox);
    expect(sandbox.out).toBe(nativeOutcome(GREET));
  });
});
