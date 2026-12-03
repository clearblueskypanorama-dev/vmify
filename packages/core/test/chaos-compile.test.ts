import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileMeshModule } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { validateProgram } from '../src/isa/validate.js';
import { Op, instructionSize } from '../src/isa/spec.js';
import { planChaosEdges } from '../src/mesh/chaos.js';
import { runChaosHop } from '../src/runtime/chaos/index.js';
import type {
  ChaosEngineId,
  VmChaosEdge,
  SlotFile,
  VmNodeCode,
  VmProgram,
} from '../src/runtime/types.js';
import { runtime } from '../src/index.js';

const MIXED = `
  const row = { x: 3 };
  let s = 0;
  for (let i = 0; i < 8; i++) s = (s + row.x + i) | 0;
  out = s;
`;

const CROSS_CATCH = `
  let s = 0;
  try {
    for (let i = 0; i < 8; i++) {
      if (i === 5) throw new Error("boom");
      s += i;
    }
  } catch (e) {
    s = -1;
  }
  out = s;
`;

interface Outcome {
  out: unknown;
  threw: string | null;
}

function makeSandbox(): Record<string, unknown> {
  return Object.assign(Object.create(globalThis) as Record<string, unknown>, { out: undefined });
}

function nativeOutcome(code: string): Outcome {
  const sandbox = makeSandbox();
  try {
    new Function('__s', `with (__s) { ${code} }`)(sandbox);
    return { out: sandbox.out, threw: null };
  } catch (error) {
    return { out: sandbox.out, threw: (error as Error).constructor.name };
  }
}

function compile(
  code: string,
  options: {
    preset?: 'balanced' | 'hardened';
    chaosPlan?: readonly ChaosEngineId[];
    seed?: number;
    archetypes?: boolean;
  } = {},
): VmProgram {
  const parsed = parseSync('case.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error('fixture does not parse');
  const { module } = lowerProgram(parsed.program, { sourceType: 'module' });
  return compileMeshModule(module, {
    fuse: true,
    archetypes: options.archetypes ?? true,
    nodeCount: 3,
    engines: true,
    pi: true,
    integrity: true,
    chaos: true,
    chaosMaxHops: options.preset === 'hardened' ? 3 : 1,
    seed: options.seed ?? 1,
    ...(options.chaosPlan === undefined ? {} : { chaosPlan: options.chaosPlan }),
  });
}

function vmOutcome(program: VmProgram): Outcome {
  const sandbox = makeSandbox();
  try {
    runtime.runVm(program, 0, [], { globals: sandbox });
    return { out: sandbox.out, threw: null };
  } catch (error) {
    return { out: sandbox.out, threw: (error as Error).constructor.name };
  }
}

async function nativeAsyncOutcome(code: string): Promise<Outcome> {
  const sandbox = makeSandbox();
  try {
    await new Function(
      '__s',
      `return (async () => { with (__s) { ${code} } })();`,
    )(sandbox);
    return { out: sandbox.out, threw: null };
  } catch (error) {
    return { out: sandbox.out, threw: (error as Error).constructor.name };
  }
}

async function vmAsyncOutcome(program: VmProgram): Promise<Outcome> {
  const sandbox = makeSandbox();
  try {
    await runtime.runVm(program, 0, [], { globals: sandbox });
    return { out: sandbox.out, threw: null };
  } catch (error) {
    return { out: sandbox.out, threw: (error as Error).constructor.name };
  }
}

function countOps(program: VmProgram, opcode: number): number {
  let count = 0;
  for (const fn of program.functions) {
    const codes =
      fn.nodes === undefined || fn.nodes.length === 0
        ? [fn.code]
        : fn.nodes.map((node) => node.code);
    for (const code of codes) {
      let pc = 0;
      while (pc < code.length) {
        if (code[pc] === opcode) count++;
        pc += instructionSize(code[pc]!);
      }
    }
  }
  return count;
}

function chaosEdges(program: VmProgram): readonly VmChaosEdge[] {
  return program.functions.flatMap((fn) => fn.chaos ?? []);
}

describe('chaos compilation', () => {
  for (const engine of [0, 1, 2] as const) {
    it(`replaces every cross-node jump with CHAOS_JUMP (engine ${String(engine)})`, () => {
      const program = compile(MIXED, { chaosPlan: [engine] });
      expect(chaosEdges(program).length).toBeGreaterThan(0);
      expect(countOps(program, Op.MESH_JUMP)).toBe(0);
      expect(countOps(program, Op.CHAOS_JUMP)).toBe(chaosEdges(program).length);
      for (const edge of chaosEdges(program)) {
        expect(edge.hops[0]!.engine).toBe(engine);
      }
      expect(validateProgram(program, { skipDataflow: true })).toEqual([]);
    });
  }

  it('keeps the entry permutation and drops non-entry permutations', () => {
    const program = compile(MIXED, { chaosPlan: [0] });
    const fn = program.functions.find((candidate) => candidate.chaos !== undefined)!;
    expect(fn.nodes![0]!.permutation).toBeDefined();
    for (const node of fn.nodes!.slice(1)) expect(node.permutation).toBeUndefined();
  });

  it('matches native execution for every engine chain', () => {
    const expected = nativeOutcome(MIXED);
    for (const plan of [[0], [1], [2], [0, 2], [0, 1, 2]] as const) {
      const program = compile(MIXED, {
        preset: plan.length === 1 ? 'balanced' : 'hardened',
        chaosPlan: plan,
      });
      expect(vmOutcome(program), `plan ${plan.join(',')}`).toEqual(expected);
    }
  });

  it('matches native execution for hardened seeded hop counts', () => {
    const expected = nativeOutcome(MIXED);
    const program = compile(MIXED, { preset: 'hardened' });
    expect(vmOutcome(program)).toEqual(expected);
    expect(chaosEdges(program).some((edge) => edge.hops.length > 1)).toBe(true);
  });

  it('falls back to MESH_JUMP for cross-node catch regions', () => {
    const program = compile(CROSS_CATCH, { chaosPlan: [0], archetypes: false });
    const fn = program.functions.find((candidate) =>
      candidate.nodes?.some((node) =>
        node.handlers.some((handler) => handler.catchNode !== undefined),
      ),
    );
    expect(fn, 'fixture must produce a cross-node catch').toBeDefined();
    expect(fn!.chaos).toBeUndefined();
    expect(vmOutcome(program)).toEqual(nativeOutcome(CROSS_CATCH));
  });

  it('is seed-deterministic and seed-sensitive', () => {
    const first = compile(MIXED, { seed: 7 });
    const second = compile(MIXED, { seed: 7 });
    const third = compile(MIXED, { seed: 8 });
    expect(first).toEqual(second);
    expect(JSON.stringify(chaosEdges(first))).not.toBe(JSON.stringify(chaosEdges(third)));
  });

  it('detects a chaos program byte flip before execution', () => {
    const program = compile(MIXED, { chaosPlan: [0] });
    const fn = program.functions.find((candidate) => candidate.chaos !== undefined)!;
    fn.chaos![0]!.hops[0]!.prog[0] = fn.chaos![0]!.hops[0]!.prog[0]! ^ 1;
    expect(() => runtime.runVm(program, 0, [], { globals: makeSandbox() })).toThrow(RangeError);
  });
});

describe('chaos anti-analysis gates', () => {
  function firstHop(program: VmProgram) {
    const fn = program.functions.find((candidate) => candidate.chaos !== undefined)!;
    const slots = Array.from({ length: fn.slotCount }, (_, index) => index);
    const hop = fn.chaos![0]!.hops[0]!;
    let salt = 0;
    for (const node of fn.nodes!) {
      let pc = 0;
      while (pc < node.code.length) {
        if (node.code[pc] === Op.CHAOS_JUMP) salt = node.code[pc + 2]!;
        pc += instructionSize(node.code[pc]!);
      }
    }
    return { hop, slots, salt };
  }

  it('breaks the route when an injected braid square is removed', () => {
    const { hop, slots, salt } = firstHop(compile(MIXED, { chaosPlan: [0] }));
    const original = runtimeChaosRoute(hop, slots, salt);
    let removed = -1;
    for (let i = 0; i + 1 < hop.prog.length; i++) {
      if (hop.prog[i] === hop.prog[i + 1]) {
        removed = i;
        break;
      }
    }
    expect(removed, 'engine 0 emits at least one σ_g² pair').toBeGreaterThanOrEqual(0);
    const stripped = new Uint8Array([...hop.prog.slice(0, removed), ...hop.prog.slice(removed + 2)]);
    const tampered = runtimeChaosRoute({ ...hop, prog: stripped }, slots, salt);
    expect(tampered).not.toBe(original);
  });

  it('rejects a transplanted salt without throwing', () => {
    const { hop, slots, salt } = firstHop(compile(MIXED, { chaosPlan: [0] }));
    const original = runtimeChaosRoute(hop, slots, salt);
    const transplanted = runtimeChaosRoute(hop, slots, (salt + 2) & 0xffff);
    expect(transplanted).not.toBe(original);
  });

  it('keeps CHAOS_JUMP out of hot loops', () => {
    const hot = (iterations: number) => `
      let s = 0;
      for (let i = 0; i < ${String(iterations)}; i++) s = (s + i * 3) | 0;
      out = s > 0 ? "a" : "b";
    `;
    const shortRun = runWithCounters(compile(hot(8), { chaosPlan: [1] }));
    const longRun = runWithCounters(compile(hot(400), { chaosPlan: [1] }));
    expect(shortRun.chaos).toBeLessThan(8);
    expect(longRun.chaos).toBe(shortRun.chaos);
  });

  it('keeps await and parallel async calls equivalent', async () => {
    const code = `
      async function sum(n) {
        let s = 0;
        for (let i = 0; i < n; i++) s += await Promise.resolve(i);
        return s;
      }
      async function run() {
        const all = await Promise.all([sum(4), sum(5), sum(6)]);
        out = all.join(",");
      }
      await run();
    `;
    for (const preset of ['balanced', 'hardened'] as const) {
      expect(await vmAsyncOutcome(compile(code, { preset, chaosPlan: [0, 2] }))).toEqual(
        await nativeAsyncOutcome(code),
      );
    }
  });

  it('never assigns engine 2 to a one-hop edge', () => {    for (let seed = 1; seed <= 20; seed++) {
      const program = compile(MIXED, { preset: 'hardened', seed });
      for (const edge of chaosEdges(program)) {
        if (edge.hops.length === 1) expect(edge.hops[0]!.engine).not.toBe(2);
      }
    }
  });
});

function runtimeChaosRoute(
  hop: VmChaosEdge['hops'][number],
  slots: readonly unknown[],
  salt: number,
): number {
  let moved = slots as unknown as SlotFile;
  let route = salt;
  const result = runChaosHop(hop.engine, moved, hop.ticket, route, hop.prog);
  moved = result.slots;
  route = result.out32;
  return route;
}

function runWithCounters(program: VmProgram): { chaos: number } {
  const counters = new Uint32Array(128);
  runtime.runVm(program, 0, [], { globals: makeSandbox(), counters });
  return { chaos: counters[Op.CHAOS_JUMP] ?? 0 };
}

describe('chaos planner limits', () => {
  const salt = 0x1234;
  function syntheticNodes(): VmNodeCode[] {
    return [
      {
        nodeId: 0,
        code: new Uint16Array([Op.MESH_JUMP, 1, 0]),
        consts: [],
        blocks: [{ id: 0, offset: 0 }],
        handlers: [],
      },
      {
        nodeId: 1,
        code: new Uint16Array([Op.RET, 0]),
        consts: [],
        blocks: [{ id: 0, offset: 0 }],
        handlers: [],
      },
    ];
  }

  it('walks the one-way fallback chain instead of cycling', () => {
    const requirements: readonly [number, readonly ChaosEngineId[], ChaosEngineId][] = [
      [100, [0], 0],
      [100, [1], 1],
      [200, [2], 2],
      [200, [0], 1],
      [300, [0], 1],
      [300, [2], 1],
    ];
    for (const [slotCount, forced, expected] of requirements) {
      const plan = planChaosEdges(syntheticNodes(), {
        seed: 1,
        functionId: 0,
        slotCount,
        maxHops: 1,
        layouts: [undefined, undefined],
        forcedEngines: forced,
      });
      expect(plan, `N=${String(slotCount)} plan ${forced.join(',')}`).not.toBeNull();
      expect(plan!.edges[0]!.hops[0]!.engine).toBe(expected);
    }

    for (const slotCount of [362, 400]) {
      for (const forced of [[0], [1], [2]] as const) {
        const plan = planChaosEdges(syntheticNodes(), {
          seed: 1,
          functionId: 0,
          slotCount,
          maxHops: 1,
          layouts: [undefined, undefined],
          forcedEngines: forced,
        });
        expect(plan, `N=${String(slotCount)} must fall back`).toBeNull();
      }
    }
  });

  it('rejects a plan over the byte budget', () => {
    const plan = planChaosEdges(syntheticNodes(300), {
      seed: 1,
      functionId: 0,
      slotCount: 300,
      maxHops: 1,
      layouts: [undefined, undefined],
      forcedEngines: [1],
      budgetBytes: 1,
    });
    expect(plan).toBeNull();
  });
});
