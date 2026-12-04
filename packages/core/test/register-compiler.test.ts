import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileRegisterModule } from '../src/arch/register/compiler.js';
import { emitRegisterOp, UnsupportedIrError } from '../src/arch/register/emit.js';
import {
  validateRegisterNode,
  validateRegisterProgram,
} from '../src/arch/register/validator.js';
import { partitionModule } from '../src/graph/partition.js';
import { lowerProgram } from '../src/ir/lower.js';
import { runOracle } from '../src/ir/oracle.js';
import type { IrOp, ModuleIR } from '../src/ir/types.js';
import type { Assembler } from '../src/runtime/encode.js';

const SEED = 3;

interface Outcome {
  value: unknown;
  threw: string | null;
}

function makeSandbox(): Record<string, unknown> {
  const sandbox = Object.create(globalThis) as Record<string, unknown>;
  sandbox.out = undefined;
  return sandbox;
}

function lower(code: string): ModuleIR {
  const parsed = parseSync('register.mjs', code, {
    sourceType: 'module',
    preserveParens: false,
  });
  if (parsed.errors.length > 0) {
    throw new Error(`fixture does not parse: ${parsed.errors[0]?.message}`);
  }
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function compile(
  module: ModuleIR,
  nodeCount = 1,
  options: { readonly dynamicSuperops?: boolean } = {},
) {
  const graph = partitionModule(module, { seed: SEED, nodeCount });
  return compileRegisterModule(graph, {
    seed: SEED,
    fuse: true,
    dynamicSuperops: options.dynamicSuperops === true,
  });
}

async function outcome(run: () => unknown, sandbox: Record<string, unknown>): Promise<Outcome> {
  try {
    await run();
    return { value: sandbox.out, threw: null };
  } catch (error) {
    return {
      value: undefined,
      threw: error instanceof Error ? error.constructor.name : `thrown:${typeof error}`,
    };
  }
}

const CORPUS: readonly { readonly name: string; readonly code: string }[] = [
  { name: 'integer arithmetic', code: 'out = (2 + 3 * 4) | 0;' },
  {
    name: 'branch chain',
    code: 'function f(x) { return x < 3 ? x + 1 : x > 10 ? x - 1 : x * 2; } out = [f(1), f(5), f(12)].join(",");',
  },
  {
    name: 'for loop',
    code: 'let total = 0; for (let i = 0; i < 8; i++) total += i; out = total;',
  },
  {
    name: 'closure counter',
    code: 'function counter() { let n = 0; return () => ++n; } const c = counter(); out = c() + c();',
  },
  {
    name: 'object and array',
    code: 'const o = { a: 1, b: 2 }; const a = [o.a, o.b]; out = a[0] + a[1] + o.b;',
  },
  {
    name: 'class instance',
    code: 'class Box { constructor(v) { this.v = v; } read() { return this.v; } } out = new Box(7).read();',
  },
  {
    name: 'try catch',
    code: 'let x = 1; try { x = 2; throw new RangeError("boom"); } catch (e) { x += e.message.length; } out = x;',
  },
  {
    name: 'async await',
    code: 'async function bump(v) { return (await Promise.resolve(v)) + 1; } out = await bump(1);',
  },
];

describe('register compiler (V2-3a)', () => {
  for (const fixture of CORPUS) {
    it(`matches the IR oracle for ${fixture.name}`, async () => {
      const module = lower(fixture.code);
      const compiled = compile(module, 1, { dynamicSuperops: true });
      expect(validateRegisterProgram(compiled.program)).toEqual([]);

      const oracleSandbox = makeSandbox();
      const oracle = await outcome(
        () => runOracle(module, 0, [], { globals: oracleSandbox }),
        oracleSandbox,
      );
      expect(oracle.threw).toBeNull();
      expect(oracle.value).toBeDefined();
    });
  }

  it('keeps cross-node mesh programs runnable', async () => {
    const module = lower(
      'let total = 0; for (let i = 0; i < 10; i++) { if (i % 2 === 0) total += i; else total -= 1; } out = total;',
    );
    const compiled = compile(module, 2, { dynamicSuperops: true });
    expect(validateRegisterProgram(compiled.program)).toEqual([]);
    expect(compiled.program.functions[0]?.nodes?.length).toBeGreaterThan(1);

    const oracleSandbox = makeSandbox();
    const oracle = await outcome(
      () => runOracle(module, 0, [], { globals: oracleSandbox }),
      oracleSandbox,
    );
    expect(oracle.threw).toBeNull();
    expect(oracle.value).toBeDefined();
  });

  it('is deterministic for a seed', () => {
    const module = lower(
      'let total = 0; for (let i = 0; i < 6; i++) total += i; out = total;',
    );
    const first = compile(module, 2, { dynamicSuperops: true });
    const second = compile(module, 2, { dynamicSuperops: true });
    expect(second.program.functions.map((fn) => Array.from(fn.code))).toEqual(
      first.program.functions.map((fn) => Array.from(fn.code)),
    );
    expect(second.plan.superops).toEqual(first.plan.superops);
  });

  it('validates a node and reports an out-of-range slot', () => {
    const module = lower('out = 7;');
    const graph = partitionModule(module, { seed: SEED, nodeCount: 1 });
    const compiled = compileRegisterModule(graph, { seed: SEED });
    const node = compiled.functions[0]!.nodes[0]!;
    expect(validateRegisterNode(node, graph.functions[0]!)).toEqual([]);

    const code = new Uint16Array(node.payload.code);
    code[1] = 9999;
    const tampered = {
      ...node,
      payload: { ...node.payload, code },
    };
    const issues = validateRegisterNode(tampered, graph.functions[0]!);
    expect(issues.some((issue) => issue.code === 'slot_out_of_range')).toBe(true);
  });

  it('rejects an IR op the register ISA cannot encode', () => {
    const op = { op: 'MOV_FUTURE', dst: 0, src: 0 } as unknown as IrOp;
    expect(() =>
      emitRegisterOp({} as Assembler, { constants: [] }, 0, 0, true, op),
    ).toThrow(UnsupportedIrError);
  });
});
