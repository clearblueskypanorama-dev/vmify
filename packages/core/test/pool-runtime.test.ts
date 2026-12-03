import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileMeshModule } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { Op } from '../src/isa/spec.js';
import { packProgram } from '../src/pack/index.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';
import {
  DEFAULT_MAX_RESIDENT_NODES,
  NodePool,
  sealProgramNodes,
  type NodePoolStats,
} from '../src/runtime/pool.js';
import type { VmNodeCode, VmProgram } from '../src/runtime/types.js';
import { runVm } from '../src/runtime/vm.js';

const SYNC_SOURCE = `
  const row = { x: 3 };
  let s = 0;
  for (let i = 0; i < 8; i++) s = (s + row.x + i) | 0;
  out = s;
`;

const THROW_SOURCE = `
  function explode(n) {
    if (n === 0) throw new Error("boom");
    return explode(n - 1) + 1;
  }
  try {
    explode(3);
  } catch (e) {
    out = "caught";
  }
`;

const ASYNC_SOURCE = `
  async function work(n) {
    let s = 0;
    for (let i = 0; i < n; i++) s += await Promise.resolve(i);
    return s;
  }
  async function main() {
    const all = await Promise.all([work(3), work(4), work(5)]);
    out = all.join(",");
  }
  await main();
`;

function moduleOf(code: string) {
  const parsed = parseSync('case.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error('fixture does not parse');
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function compile(code: string, nodeCount = 3): VmProgram {
  return compileMeshModule(moduleOf(code), {
    fuse: true,
    archetypes: true,
    nodeCount,
    engines: true,
    pi: true,
    integrity: true,
    chaos: true,
    chaosMaxHops: 1,
    seed: 1,
  });
}

function makeSandbox(): Record<string, unknown> {
  const sandbox = Object.create(globalThis) as Record<string, unknown>;
  sandbox.out = undefined;
  return sandbox;
}

function meshStats(): NodePoolStats {
  return {
    spawns: 0,
    evictions: 0,
    wipes: 0,
    softCapOverflows: 0,
    activeNodes: 0,
    totalPins: 0,
  };
}

function meshFunction(program: VmProgram) {
  const fnId = program.functions.findIndex((fn) => (fn.nodes?.length ?? 0) > 1);
  expect(fnId).toBeGreaterThanOrEqual(0);
  return { fnId, fn: program.functions[fnId]! };
}

function emittedRunner(
  program: VmProgram,
  options: boolean | { packed?: boolean; maxResidentNodes?: number } = false,
): (id: number, args: unknown[], tv: unknown, env?: unknown) => unknown {
  const opts = typeof options === 'boolean' ? { packed: options } : options;
  const code = emitStandaloneRuntime(program, {
    runtimeFnName: '__pool_run',
    ...(opts.packed === true ? { packed: packProgram(program, { seed: 0x5eed }) } : {}),
    ...(opts.maxResidentNodes === undefined ? {} : { maxResidentNodes: opts.maxResidentNodes }),
  });
  const factory = new Function(`${code}\nreturn __pool_run;`) as () => (
    id: number,
    args: unknown[],
    tv: unknown,
    env?: unknown,
  ) => unknown;
  return factory();
}

describe('NodePool runtime', () => {
  it('spawns lazily, releases every pin and reuses entries across calls', async () => {
    const sealed = sealProgramNodes(compile(SYNC_SOURCE));
    const stats = meshStats();
    const pool = new NodePool(sealed, 4, stats);
    expect(stats.activeNodes).toBe(0);
    expect(stats.spawns).toBe(0);

    const first = makeSandbox();
    expect(runVm(sealed, 0, [], { globals: first, pool })).toBeUndefined();
    expect(first.out).toBe(52);
    expect(stats.spawns).toBeGreaterThan(0);
    expect(stats.totalPins).toBe(0);

    const spawns = stats.spawns;
    const second = makeSandbox();
    expect(runVm(sealed, 0, [], { globals: second, pool })).toBeUndefined();
    expect(second.out).toBe(52);
    expect(stats.spawns).toBe(spawns);
    expect(stats.totalPins).toBe(0);
  });

  it('wipes an unpinned LRU entry and soft-caps when every node is pinned', () => {
    const sealed = sealProgramNodes(compile(SYNC_SOURCE));
    const { fnId } = meshFunction(sealed);
    const stats = meshStats();
    const pool = new NodePool(sealed, 1, stats);

    const first = pool.acquire(fnId, 0);
    const second = pool.acquire(fnId, 1);
    expect(Array.from(first).some((word) => word !== 0)).toBe(true);
    expect(Array.from(second).some((word) => word !== 0)).toBe(true);
    expect(stats.softCapOverflows).toBe(1);

    pool.release(fnId, 0);
    expect(stats.evictions).toBe(1);
    expect(stats.wipes).toBe(1);
    expect(Array.from(first)).toEqual(Array.from(new Uint16Array(first.length)));
    expect(Array.from(second).some((word) => word !== 0)).toBe(true);
    expect(stats.totalPins).toBe(1);
    pool.release(fnId, 1);
    expect(stats.totalPins).toBe(0);
  });

  it('does not respawn on a self-jump inside the same node', () => {
    const CONST = Op.CONST;
    const ADD = Op.ADD_I32;
    const JLT = Op.JLT;
    const MESH = Op.MESH_JUMP;
    const RET = Op.RET;
    const code = new Uint16Array([
      CONST, 0, 0,
      CONST, 1, 1,
      ADD, 0, 0, 1,
      CONST, 2, 2,
      JLT, 0, 2, 20,
      MESH, 0, 6,
      RET, 0,
    ]);
    const empty: VmNodeCode = {
      nodeId: 0,
      code: new Uint16Array([RET, 0]),
      consts: [0, 1, 2],
      blocks: [],
      handlers: [],
    };
    const program: VmProgram = {
      functions: [
        {
          code,
          consts: [0, 1, 2],
          slotCount: 3,
          paramCount: 0,
          capturedSlots: [],
          nodes: [
            { ...empty, code },
            { ...empty, nodeId: 1 },
          ],
        },
      ],
    };
    const sealed = sealProgramNodes(program);
    const stats = meshStats();
    const pool = new NodePool(sealed, 1, stats);
    expect(runVm(sealed, 0, [], { globals: {}, pool })).toBe(2);
    expect(stats.spawns).toBe(1);
    expect(stats.evictions).toBe(0);
    expect(stats.totalPins).toBe(0);
  });

  it('releases pins after an exception unwind', () => {
    const sealed = sealProgramNodes(compile(THROW_SOURCE));
    const stats = meshStats();
    const pool = new NodePool(sealed, 2, stats);
    const sandbox = makeSandbox();
    expect(runVm(sealed, 0, [], { globals: sandbox, pool })).toBeUndefined();
    expect(sandbox.out).toBe('caught');
    expect(stats.totalPins).toBe(0);
  });

  it('transfers a cross-node catch through the pool', () => {
    const thrown = 'cross-node';
    const entryCode = new Uint16Array([Op.CONST, 0, 0, Op.THROW, 0]);
    const catchCode = new Uint16Array([Op.RET, 0]);
    const entry: VmNodeCode = {
      nodeId: 0,
      code: entryCode,
      consts: [thrown],
      blocks: [{ id: 0, offset: 0 }],
      handlers: [
        { tryStart: 0, tryEnd: 0, catchOffset: 0, catchSlot: 0, catchNode: 1 },
      ],
    };
    const catcher: VmNodeCode = {
      nodeId: 1,
      code: catchCode,
      consts: [],
      blocks: [{ id: 0, offset: 0 }],
      handlers: [],
    };
    const program: VmProgram = {
      functions: [
        {
          code: entryCode,
          consts: [thrown],
          slotCount: 1,
          paramCount: 0,
          capturedSlots: [],
          nodes: [entry, catcher],
        },
      ],
    };
    const sealed = sealProgramNodes(program);
    const stats = meshStats();
    const pool = new NodePool(sealed, 2, stats);
    expect(runVm(sealed, 0, [], { globals: {}, pool })).toBe(thrown);
    expect(stats.totalPins).toBe(0);

    const emitted = emittedRunner(sealed)(0, [], undefined, {});
    expect(emitted).toBe(thrown);
  });

  it('keeps pins balanced across parallel async suspensions', async () => {
    const sealed = sealProgramNodes(compile(ASYNC_SOURCE, 6));
    const stats = meshStats();
    const pool = new NodePool(sealed, 1, stats);
    const sandbox = makeSandbox();
    await runVm(sealed, 0, [], { globals: sandbox, pool });
    expect(sandbox.out).toBe('3,6,10');
    expect(stats.totalPins).toBe(0);
    expect(stats.softCapOverflows).toBeGreaterThan(0);
  });

  it('matches runVm for emitted literal and packed runtimes', () => {
    const sealed = sealProgramNodes(compile(SYNC_SOURCE));
    const direct = makeSandbox();
    runVm(sealed, 0, [], { globals: direct });

    const literal = makeSandbox();
    emittedRunner(sealed)(0, [], undefined, literal);
    expect(literal.out).toBe(direct.out);

    const packed = makeSandbox();
    emittedRunner(sealed, true)(0, [], undefined, packed);
    expect(packed.out).toBe(direct.out);
  });

  it('survives Map.prototype patching after load', () => {
    const sealed = sealProgramNodes(compile(SYNC_SOURCE));
    const runner = emittedRunner(sealed);
    const original = Map.prototype.get;
    const sandbox = makeSandbox();
    try {
      Map.prototype.get = () => undefined;
      runner(0, [], undefined, sandbox);
    } finally {
      Map.prototype.get = original;
    }
    expect(sandbox.out).toBe(52);
  });

  it('releases all pins on unhandled async rejection and resumes single-node async helpers', async () => {
    const rejectSource = `
      async function fail(n) {
        const row = { x: n };
        let s = 0;
        for (let i = 0; i < 4; i++) s = (s + row.x + i) | 0;
        await Promise.reject(new Error("async-boom-" + s));
      }
      await fail(2);
    `;
    const sealedReject = sealProgramNodes(compile(rejectSource));
    const stats = meshStats();
    const pool = new NodePool(sealedReject, 1, stats);
    await expect(runVm(sealedReject, 0, [], { globals: makeSandbox(), pool })).rejects.toThrow(
      'async-boom-14',
    );
    expect(stats.totalPins).toBe(0);

    // A single-node async helper inside a sealed-mesh program must not crash in standalone _ra.
    const mixedAsync = `
      async function leaf(x) { return (await Promise.resolve(x)) + 1; }
      async function main() {
        const row = { x: 3 };
        let s = 0;
        for (let i = 0; i < 4; i++) s = (s + row.x + i) | 0;
        out = s + (await leaf(10));
      }
      await main();
    `;
    const sealedMixed = sealProgramNodes(compile(mixedAsync));
    expect(sealedMixed.functions.some((fn) => fn.isAsync === true && fn.nodes === undefined)).toBe(
      true,
    );
    const sandbox = makeSandbox();
    await emittedRunner(sealedMixed, { maxResidentNodes: 1 })(0, [], undefined, sandbox);
    expect(sandbox.out).toBe(29);
  });

  it('keeps pins balanced across native callback re-entrancy (return and uncaught throw)', () => {
    const cbNormal = `
      function step(x) {
        const row = { k: 2 };
        let s = x;
        for (let i = 0; i < 3; i++) s = (s + row.k + i) | 0;
        return s;
      }
      out = [1, 2, 3].map(step).join(",");
    `;
    const sealedNormal = sealProgramNodes(compile(cbNormal));
    const stats = meshStats();
    const pool = new NodePool(sealedNormal, 1, stats);
    const sandbox = makeSandbox();
    runVm(sealedNormal, 0, [], { globals: sandbox, pool });
    expect(sandbox.out).toBe('10,11,12');
    expect(stats.totalPins).toBe(0);

    const cbThrow = `
      function boom(x) {
        const row = { k: 2 };
        let s = x;
        for (let i = 0; i < 3; i++) s = (s + row.k + i) | 0;
        if (x === 2) throw new Error("cb-boom-" + s);
        return s;
      }
      out = [1, 2, 3].map(boom);
    `;
    const sealedThrow = sealProgramNodes(compile(cbThrow));
    const throwStats = meshStats();
    const throwPool = new NodePool(sealedThrow, 1, throwStats);
    expect(() =>
      runVm(sealedThrow, 0, [], { globals: makeSandbox(), pool: throwPool }),
    ).toThrow('cb-boom-11');
    expect(throwStats.totalPins).toBe(0);
    // Standalone _cc path (no try/catch handlers in program) also throws cleanly and stays reusable.
    const runner = emittedRunner(sealedThrow, { maxResidentNodes: 1 });
    expect(() => runner(0, [], undefined, makeSandbox())).toThrow('cb-boom-11');
  });

  it('evicts, wipes, and respawns sealed nodes end-to-end under maxResidentNodes=1', () => {
    const multi = `
      function branch(k) {
        const row = { a: 2, b: 5 };
        let s = 0;
        for (let i = 0; i < 4; i++) s = (s + row.a + i) | 0;
        if (k % 2 === 0) return s + row.b + k;
        return s - row.b + k;
      }
      let total = 0;
      for (let i = 0; i < 6; i++) total += branch(i);
      out = total;
    `;
    const sealed = sealProgramNodes(compile(multi, 6));
    const stats = meshStats();
    const pool = new NodePool(sealed, 1, stats);
    const direct = makeSandbox();
    runVm(sealed, 0, [], { globals: direct, pool });
    expect(stats.evictions).toBeGreaterThan(0);
    expect(stats.wipes).toBe(stats.evictions);
    expect(stats.totalPins).toBe(0);

    const standalone = makeSandbox();
    emittedRunner(sealed, { packed: true, maxResidentNodes: 1 })(0, [], undefined, standalone);
    expect(standalone.out).toBe(direct.out);
  });

  it('does not wipe stored bytecode of an unsealed mesh node in a pooled standalone runtime', () => {
    const unsealedA = compile(SYNC_SOURCE);
    const unsealedB = compile(SYNC_SOURCE);
    // Seal fn 1 at its real fnId=1 while leaving fn 0 unsealed, so hasNodePool === true.
    const sealedTwo = sealProgramNodes({
      functions: [unsealedA.functions[0]!, unsealedB.functions[0]!],
    });
    const mixed: VmProgram = {
      functions: [unsealedA.functions[0]!, sealedTwo.functions[1]!],
    };
    const runner = emittedRunner(mixed, { maxResidentNodes: 1 });
    const first = makeSandbox();
    runner(0, [], undefined, first);
    const second = makeSandbox();
    runner(1, [], undefined, second);
    const third = makeSandbox();
    runner(0, [], undefined, third);
    expect(first.out).toBe(52);
    expect(second.out).toBe(52);
    expect(third.out).toBe(52);
  });

  it('evicts, wipes, and respawns under default maxResidentNodes=4 when nodeCount is 8..12 (D16)', () => {
    const source = `
      function stageA(x) {
        const box = { v: x + 1, k: 3 };
        let acc = 0;
        for (let i = 0; i < 4; i++) acc = (acc + box.v + i) | 0;
        if (x % 2 === 0) return acc + box.k;
        return acc - box.k;
      }
      function stageB(x) {
        const pair = { p: x * 2, q: 7 };
        let sum = 0;
        for (let i = 0; i < 3; i++) sum = (sum + pair.p - i) | 0;
        if (sum > 10) return sum ^ pair.q;
        return sum + pair.q;
      }
      function stageC(x) {
        const meta = { m: x + 5, n: 11 };
        let acc = meta.m;
        for (let i = 0; i < 3; i++) acc = (acc + meta.n + i) | 0;
        return acc;
      }
      let total = 0;
      for (let round = 0; round < 3; round++) {
        total += stageA(round) + stageB(round) + stageC(round);
      }
      out = total;
    `;
    const sealed = sealProgramNodes(compile(source, 10));
    const totalNodes = sealed.functions.reduce((sum, fn) => sum + (fn.nodes?.length ?? 0), 0);
    expect(totalNodes).toBeGreaterThanOrEqual(8);

    const stats = meshStats();
    const pool = new NodePool(sealed, DEFAULT_MAX_RESIDENT_NODES, stats);
    const direct = makeSandbox();
    runVm(sealed, 0, [], { globals: direct, pool });
    expect(stats.spawns).toBeGreaterThan(DEFAULT_MAX_RESIDENT_NODES);
    expect(stats.evictions).toBeGreaterThan(0);
    expect(stats.wipes).toBe(stats.evictions);
    expect(stats.activeNodes).toBeLessThanOrEqual(DEFAULT_MAX_RESIDENT_NODES);
    expect(stats.totalPins).toBe(0);

    const standalone = makeSandbox();
    emittedRunner(sealed, { packed: true, maxResidentNodes: DEFAULT_MAX_RESIDENT_NODES })(
      0,
      [],
      undefined,
      standalone,
    );
    expect(standalone.out).toBe(direct.out);
  });
});

