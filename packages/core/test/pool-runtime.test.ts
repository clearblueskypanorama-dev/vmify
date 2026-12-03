import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileMeshModule } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { Op } from '../src/isa/spec.js';
import { packProgram } from '../src/pack/index.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';
import { NodePool, sealProgramNodes, type NodePoolStats } from '../src/runtime/pool.js';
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

function emittedRunner(program: VmProgram, packed = false): (id: number, args: unknown[], tv: unknown, env?: unknown) => unknown {
  const code = emitStandaloneRuntime(program, {
    runtimeFnName: '__pool_run',
    ...(packed ? { packed: packProgram(program, { seed: 0x5eed }) } : {}),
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
});
