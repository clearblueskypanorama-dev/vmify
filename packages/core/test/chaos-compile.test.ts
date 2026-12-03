import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileMeshModule } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { computeLoopDepths } from '../src/ir/loops.js';
import { validateProgram } from '../src/isa/validate.js';
import { Op, instructionSize } from '../src/isa/spec.js';
import { planChaosEdges } from '../src/mesh/chaos.js';
import { planMeshFunction } from '../src/mesh/partition.js';
import { runChaosHop, synthesizeChaosHop } from '../src/runtime/chaos/index.js';
import { buildChaosPlans } from '../src/runtime/chaos/plans.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';
import { computeDigestChain } from '../src/runtime/integrity.js';
import type {
  ChaosEngineId,
  VmChaosEdge,
  SlotFile,
  VmNodeCode,
  VmProgram,
} from '../src/runtime/types.js';
import { obfuscate, runtime } from '../src/index.js';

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
  const seed = options.seed ?? 1;
  const chaosPlans = buildChaosPlans(seed);
  const program = compileMeshModule(module, {
    fuse: true,
    archetypes: options.archetypes ?? true,
    nodeCount: 3,
    engines: true,
    pi: true,
    integrity: true,
    chaos: true,
    chaosMaxHops: options.preset === 'hardened' ? 3 : 1,
    seed,
    chaosPlans,
    ...(options.chaosPlan === undefined ? {} : { chaosPlan: options.chaosPlan }),
  });
  PROGRAM_PLANS.set(program, chaosPlans);
  return program;
}

const PROGRAM_PLANS = new WeakMap<VmProgram, ReadonlyMap<number, unknown>>();

function vmOutcome(program: VmProgram): Outcome {
  const sandbox = makeSandbox();
  const chaosPlans = PROGRAM_PLANS.get(program);
  try {
    runtime.runVm(program, 0, [], {
      globals: sandbox,
      ...(chaosPlans === undefined ? {} : { chaosPlans }),
    });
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
  const chaosPlans = PROGRAM_PLANS.get(program);
  try {
    await runtime.runVm(program, 0, [], {
      globals: sandbox,
      ...(chaosPlans === undefined ? {} : { chaosPlans }),
    });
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
  for (const engine of [0, 1, 2, 3, 4] as const) {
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

  it('requires chaosPlans for engine 4 at run and emit time', () => {
    const program = compile(MIXED, { chaosPlan: [4] });
    expect(
      chaosEdges(program).some((edge) => edge.hops.some((hop) => hop.engine === 4)),
    ).toBe(true);
    expect(() => runtime.runVm(program, 0, [], { globals: makeSandbox() })).toThrow(
      /chaosPlans/,
    );
    expect(() => emitStandaloneRuntime(program)).toThrow(/chaosPlans/);
  });

  it('keeps the entry permutation and drops non-entry permutations', () => {
    const program = compile(MIXED, { chaosPlan: [0] });
    const fn = program.functions.find((candidate) => candidate.chaos !== undefined)!;
    expect(fn.nodes![0]!.permutation).toBeDefined();
    for (const node of fn.nodes!.slice(1)) expect(node.permutation).toBeUndefined();
  });

  it('matches native execution for every engine chain', () => {
    const expected = nativeOutcome(MIXED);
    for (const plan of [[0], [1], [2], [3], [4], [0, 2], [0, 1, 2], [0, 3], [0, 4], [4, 2, 3]] as const) {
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

  it('rejects a tampered chaos byte in standalone _vf (including selective relocation)', () => {
    const source = `
      let outer = 3;
      function compute(n) {
        "use vmify";
        const row = { x: outer };
        let s = 0;
        for (let i = 0; i < n; i++) s = (s + row.x + i) | 0;
        return s;
      }
      globalThis.__chaos_vf_out = compute(8);
    `;
    const emitted = obfuscate(source, {
      preset: 'balanced',
      mode: 'selective',
      seed: 5,
      packaging: 'literal',
    }).code;
    // Flip the first byte inside the first chaos hop's `new Uint8Array([b0,...])`.
    const tampered = emitted.replace(
      /x:\[\[\[\d+,\d+,new Uint8Array\(\[(\d+)/,
      (match, firstByte: string) => match.slice(0, -firstByte.length) + String(Number(firstByte) ^ 1),
    );
    expect(tampered).not.toBe(emitted);
    expect(() => new Function(tampered)()).toThrow(RangeError);
  });

  it('survives Map.prototype monkey-patching after standalone init (Engine 1)', () => {
    const program = compile(MIXED, { chaosPlan: [1] });
    const runtimeCode = emitStandaloneRuntime(program, { runtimeFnName: '__vmify_run' });
    const run = new Function(`${runtimeCode}\nreturn __vmify_run;`)() as (
      id: number,
      args: unknown[],
      tv: unknown,
      env: Record<string, unknown>,
    ) => unknown;
    const origForEach = Map.prototype.forEach;
    const origDelete = Map.prototype.delete;
    const origSet = Map.prototype.set;
    try {
      Map.prototype.forEach = () => {
        throw new Error('forEach hijacked');
      };
      Map.prototype.delete = () => {
        throw new Error('delete hijacked');
      };
      Map.prototype.set = () => {
        throw new Error('set hijacked');
      };
      const sandbox = makeSandbox();
      run(0, [], undefined, sandbox);
      expect(sandbox.out).toBe(nativeOutcome(MIXED).out);
    } finally {
      Map.prototype.forEach = origForEach;
      Map.prototype.delete = origDelete;
      Map.prototype.set = origSet;
    }
  });
});

describe('chaos anti-analysis gates', () => {
  it('breaks output when chaos slot remapping is bypassed while keeping routing intact', () => {
    const rich = `
      const row = { a: 3, b: 7, c: 11 };
      let s = 0;
      let t = 5;
      for (let i = 0; i < 6; i++) {
        s = (s + row.a + i) | 0;
        t = (t + row.b) | 0;
      }
      out = s * 100 + t + row.c;
    `;
    const expected = nativeOutcome(rich);
    let proved = false;
    for (let seed = 1; seed <= 12 && !proved; seed++) {
      const program = compile(rich, { chaosPlan: [0], seed });
      expect(vmOutcome(program)).toEqual(expected);
      const fn = program.functions.find((candidate) => candidate.chaos !== undefined);
      if (fn === undefined || fn.nodes === undefined) continue;
      // Rebuild each edge with an identity slot remap (empty prog) targeting the exact same route.
      const saltByEdge = new Map<number, number>();
      for (const node of fn.nodes) {
        let pc = 0;
        while (pc < node.code.length) {
          if (node.code[pc] === Op.CHAOS_JUMP) {
            saltByEdge.set(node.code[pc + 1]!, node.code[pc + 2]!);
          }
          pc += instructionSize(node.code[pc]!);
        }
      }
      const bypassedEdges: VmChaosEdge[] = fn.chaos!.map((edge, edgeId) => {
        const salt = (saltByEdge.get(edgeId) ?? 0) >>> 0;
        const dummy = Array.from({ length: fn.slotCount }, (_, i) => i) as SlotFile;
        let route = salt;
        for (const hop of edge.hops) {
          route = runChaosHop(hop.engine, dummy, hop.ticket, route, hop.prog).out32;
        }
        const identity = synthesizeChaosHop(0, 1, undefined, undefined, route, salt, seed);
        return { hops: [{ engine: 0, ticket: identity.ticket, prog: identity.prog }] };
      });
      const digests = computeDigestChain(fn.nodes, bypassedEdges);
      const bypassedNodes = fn.nodes.map((node, i) => ({ ...node, digest: digests[i]! }));
      const bypassedProgram: VmProgram = {
        functions: program.functions.map((f) =>
          f === fn ? { ...f, nodes: bypassedNodes, chaos: bypassedEdges } : f,
        ),
      };
      const outcome = vmOutcome(bypassedProgram);
      if (outcome.threw !== null || outcome.out !== expected.out) proved = true;
    }
    expect(proved).toBe(true);
  });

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

  it('keeps CHAOS_JUMP out of hot loops (static + dynamic)', () => {
    const hot = (iterations: number) => `
      const row = { k: 3 };
      let s = 0;
      for (let i = 0; i < ${String(iterations)}; i++) s = (s + i * row.k) | 0;
      out = s > 0 ? "a" : "b";
    `;
    // Static check: no block with loopDepth >= 1 may contain a CHAOS_JUMP.
    const parsed = parseSync('hot.mjs', hot(8), { sourceType: 'module', preserveParens: false });
    const { module } = lowerProgram(parsed.program, { sourceType: 'module' });
    const irFn = module.functions[0]!;
    const depths = computeLoopDepths(irFn.blocks);
    const plan = planMeshFunction(irFn, { nodeCount: 3, archetypes: true });
    const hotBlockCount = [...depths.values()].filter((d) => d >= 1).length;
    expect(hotBlockCount).toBeGreaterThan(0);
    // Every hot block must land in the same node as all of its loop edges (no cross-node jump inside loop).
    for (const block of irFn.blocks) {
      if ((depths.get(block.id) ?? 0) < 1) continue;
      const owner = plan.assignments.get(block.id);
      const t = block.terminator;
      if (t.op === 'JMP' && (depths.get(t.targetBlock) ?? 0) >= 1) {
        expect(plan.assignments.get(t.targetBlock)).toBe(owner);
      } else if (t.op === 'JMP_IF_FALSE') {
        if ((depths.get(t.thenBlock) ?? 0) >= 1) {
          expect(plan.assignments.get(t.thenBlock)).toBe(owner);
        }
        if ((depths.get(t.elseBlock) ?? 0) >= 1) {
          expect(plan.assignments.get(t.elseBlock)).toBe(owner);
        }
      }
    }

    // Dynamic check: chaos jump count is non-zero (boundaries exist) and invariant to loop iterations.
    const shortRun = runWithCounters(compile(hot(8), { chaosPlan: [1] }));
    const longRun = runWithCounters(compile(hot(400), { chaosPlan: [1] }));
    expect(shortRun.chaos).toBeGreaterThan(0);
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
  const chaosPlans = PROGRAM_PLANS.get(program);
  runtime.runVm(program, 0, [], {
    globals: makeSandbox(),
    counters,
    ...(chaosPlans === undefined ? {} : { chaosPlans }),
  });
  return { chaos: counters[Op.CHAOS_JUMP] ?? 0 };
}

describe('chaos planner limits', () => {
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

  it('picks first hops uniformly from the enabled pool', () => {
    const seen = new Set<ChaosEngineId>();
    for (let seed = 1; seed <= 80; seed++) {
      const plan = planChaosEdges(syntheticNodes(), {
        seed,
        functionId: 0,
        slotCount: 8,
        maxHops: 1,
        layouts: [undefined, undefined],
        enabledEngines: [0, 1, 3],
      });
      expect(plan).not.toBeNull();
      for (const edge of plan!.edges) {
        expect(edge.hops[0]!.engine).not.toBe(2);
        seen.add(edge.hops[0]!.engine);
      }
    }
    expect([...seen].sort()).toEqual([0, 1, 3]);
  });

  it('walks the one-way fallback chain instead of cycling', () => {
    const requirements: readonly [number, readonly ChaosEngineId[], ChaosEngineId][] = [
      [100, [0], 0],
      [100, [1], 1],
      [200, [2], 2],
      [200, [0], 1],
      [300, [0], 1],
      [300, [2], 1],
      [200, [3], 3],
      [300, [3], 1],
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
    const plan = planChaosEdges(syntheticNodes(), {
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

  it('drops forced multi-hop chain down to 1-hop when 3-hop exceeds budget', () => {
    const full = planChaosEdges(syntheticNodes(), {
      seed: 1,
      functionId: 0,
      slotCount: 8,
      maxHops: 3,
      layouts: [undefined, undefined],
      forcedEngines: [0, 1, 2],
    });
    const oneHop = planChaosEdges(syntheticNodes(), {
      seed: 1,
      functionId: 0,
      slotCount: 8,
      maxHops: 1,
      layouts: [undefined, undefined],
      forcedEngines: [0],
    });
    expect(full).not.toBeNull();
    expect(oneHop).not.toBeNull();
    expect(full!.bytes).toBeGreaterThan(oneHop!.bytes);
    const collapsed = planChaosEdges(syntheticNodes(), {
      seed: 1,
      functionId: 0,
      slotCount: 8,
      maxHops: 3,
      layouts: [undefined, undefined],
      forcedEngines: [0, 1, 2],
      budgetBytes: oneHop!.bytes,
    });
    expect(collapsed).not.toBeNull();
    expect(collapsed!.edges[0]!.hops.length).toBe(1);
  });
});
