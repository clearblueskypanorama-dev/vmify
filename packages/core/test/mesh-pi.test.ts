import { parseSync } from 'oxc-parser';
import { afterEach, describe, expect, it } from 'vitest';
import { compileMeshModule } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';
import { runVm } from '../src/runtime/vm.js';
import type { ModuleIR } from '../src/ir/types.js';
import type { VmProgram } from '../src/runtime/types.js';

const OUT = '__vmify_pi_out';

const SETTINGS = {
  archetypes: true,
  nodeCount: 4,
  engines: true,
  pi: true,
  integrity: true,
  seed: 0x1234,
} as const;

function lowerModule(code: string): ModuleIR {
  const parsed = parseSync('case.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error('fixture does not parse');
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function makeSandbox(): Record<string, unknown> {
  return Object.assign(Object.create(globalThis) as Record<string, unknown>, { [OUT]: undefined });
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.constructor.name : `thrown:${typeof error}`;
}

function isPromise(value: unknown): value is Promise<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

async function nativeOutcome(code: string): Promise<{ out: unknown; threw: string | null }> {
  const sandbox = makeSandbox();
  try {
    const runner = new Function(
      '__sandbox',
      `return (async () => { with (__sandbox) { ${code} } })();`,
    ) as (sandbox: Record<string, unknown>) => Promise<unknown>;
    await runner(sandbox);
    return { out: (globalThis as Record<string, unknown>)[OUT], threw: null };
  } catch (error) {
    return { out: (globalThis as Record<string, unknown>)[OUT], threw: errorName(error) };
  }
}

function compile(code: string): VmProgram {
  return compileMeshModule(lowerModule(code), SETTINGS);
}

async function runInterpreter(program: VmProgram): Promise<{ out: unknown; threw: string | null }> {
  const sandbox = makeSandbox();
  try {
    const result = runVm(program, 0, [], { globals: sandbox });
    if (isPromise(result)) await result;
    return { out: (globalThis as Record<string, unknown>)[OUT], threw: null };
  } catch (error) {
    return { out: (globalThis as Record<string, unknown>)[OUT], threw: errorName(error) };
  }
}

async function runEmitted(program: VmProgram): Promise<unknown> {
  const runtimeCode = emitStandaloneRuntime(program, { runtimeFnName: '__pi_run' });
  const factory = new Function(
    `${runtimeCode}\nreturn __pi_run;`,
  ) as () => (id: number, args: unknown[], thisValue: unknown) => unknown;
  const run = factory();
  const result = run(0, [], undefined);
  if (isPromise(result)) await result;
  return (globalThis as Record<string, unknown>)[OUT];
}

afterEach(() => {
  delete (globalThis as Record<string, unknown>)[OUT];
});

const CORPUS: { name: string; code: string }[] = [
  {
    name: 'hot loop with mixed compute and data roles',
    code: `
      const row = { x: 3 };
      let s = 0;
      for (let i = 0; i < 8; i++) s = (s + row.x + i) | 0;
      globalThis.${OUT} = s;
    `,
  },
  {
    name: 'closure captures across nodes',
    code: `
      function makeAdder(base) {
        let calls = 0;
        return (x) => {
          "use vmify";
          calls += 1;
          return base + x + calls;
        };
      }
      const add = makeAdder(10);
      globalThis.${OUT} = [add(1), add(2), add(3)];
    `,
  },
  {
    name: 'try/finally and cross-node catch',
    code: `
      let log = "";
      try {
        for (let i = 0; i < 6; i++) {
          if (i === 4) throw new Error("boom");
          log += i;
        }
      } catch (e) {
        log += "|" + e.message;
      } finally {
        log += "|f";
      }
      globalThis.${OUT} = log;
    `,
  },
  {
    name: 'class and super across nodes',
    code: `
      class Base {
        constructor(v) { this.v = v; }
        double() { return this.v * 2; }
      }
      class Child extends Base {
        constructor(v) { super(v + 1); }
        triple() { return this.double() + this.v; }
      }
      globalThis.${OUT} = new Child(4).triple();
    `,
  },
  {
    name: 'await inside a loop',
    code: `
      let s = 0;
      for (let i = 0; i < 4; i++) s += await Promise.resolve(i + 1);
      globalThis.${OUT} = s;
    `,
  },
  {
    name: 'recursion and object rest',
    code: `
      function pick(n) {
        const { a, ...rest } = { a: n, b: 2, c: 3 };
        return n <= 0 ? a : a + pick(n - 1) + rest.b;
      }
      globalThis.${OUT} = pick(4);
    `,
  },
];

describe('mesh slot permutation and integrity (M2.2)', () => {
  it('emits a non-identity permutation, engine ids and digests on meshes', () => {
    const program = compile(CORPUS[0]!.code);
    const nodes = program.functions.flatMap((fn) => fn.nodes ?? []);
    expect(nodes.length).toBeGreaterThan(1);
    expect(nodes.some((node) => node.engine !== undefined)).toBe(true);
    expect(nodes.some((node) => node.digest !== undefined)).toBe(true);
    const permutations = nodes.filter((node) => node.permutation !== undefined);
    expect(permutations.length).toBeGreaterThan(0);
    for (const node of permutations) {
      expect(node.permutation).toHaveLength(node.permutation!.length);
      const sorted = [...node.permutation!].sort((a, b) => a - b);
      expect(sorted).toEqual([...Array(sorted.length).keys()]);
      // Range windows stay identity, but a function with locals must move some.
      const moved = node.permutation!.some((physical, logical) => physical !== logical);
      if (node.code.length > 8) expect(moved).toBe(true);
    }
  });

  for (const item of CORPUS) {
    it(`matches native through interpreter and emitter: ${item.name}`, async () => {
      const native = await nativeOutcome(item.code);
      const program = compile(item.code);
      await expect(runInterpreter(program)).resolves.toEqual(native);
      expect(await runEmitted(program)).toEqual(native.out);
    });
  }

  it('rejects a tampered mesh node before execution', async () => {
    const program = compile(CORPUS[0]!.code);
    const fn = program.functions.find((candidate) => candidate.nodes !== undefined)!;
    const nodeIndex = fn.nodes!.findIndex((node) => node.digest !== undefined);
    const nodes = fn.nodes!.map((node, index) => {
      if (index !== nodeIndex) return node;
      const code = new Uint16Array(node.code);
      code[0] = (code[0]! + 1) & 0xffff;
      return { ...node, code };
    });
    const tampered: VmProgram = {
      functions: program.functions.map((candidate) =>
        candidate === fn ? { ...candidate, code: nodes[0]!.code, nodes } : candidate,
      ),
    };
    expect(() => runVm(tampered, 0, [])).toThrow(/integrity/);
  });

  it('rejects tampering in the emitted standalone runtime', () => {
    const program = compile(CORPUS[0]!.code);
    const fn = program.functions.find((candidate) => candidate.nodes !== undefined)!;
    const nodes = fn.nodes!.map((node, index) => {
      if (index !== 0) return node;
      const code = new Uint16Array(node.code);
      code[code.length - 1] = (code[code.length - 1]! + 1) & 0xffff;
      return { ...node, code };
    });
    const tampered: VmProgram = {
      functions: program.functions.map((candidate) =>
        candidate === fn ? { ...candidate, code: nodes[0]!.code, nodes } : candidate,
      ),
    };
    const code = emitStandaloneRuntime(tampered, { runtimeFnName: '__pi_tamper' });
    const run = new Function(
      `${code}\nreturn __pi_tamper;`,
    ) as () => (id: number, args: unknown[], thisValue: unknown) => unknown;
    expect(() => run()(0, [], undefined)).toThrow(/integrity/);
  });

  it('remaps slots before writing catchSlot on a cross-node catch with pi', async () => {
    const item = CORPUS[2]!;
    const native = await nativeOutcome(item.code);
    const program = compileMeshModule(lowerModule(item.code), {
      archetypes: false,
      nodeCount: 2,
      pi: true,
      integrity: true,
      seed: 0x1234,
    });
    const hasCrossCatch = program.functions.some((fn) =>
      fn.nodes?.some((node) => node.handlers.some((h) => h.catchNode !== undefined)),
    );
    expect(hasCrossCatch).toBe(true);
    await expect(runInterpreter(program)).resolves.toEqual(native);
    expect(await runEmitted(program)).toEqual(native.out);
  });
});
