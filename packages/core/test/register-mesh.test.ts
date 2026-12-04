import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { emitRegisterRuntime } from '../src/arch/register/emitter.js';
import { validateRegisterProgram } from '../src/arch/register/validator.js';
import { Op } from '../src/isa/spec.js';
import { lowerProgram } from '../src/ir/lower.js';
import { runOracle } from '../src/ir/oracle.js';
import type { ModuleIR } from '../src/ir/types.js';
import type { JsExpr, JsStmt } from '../src/js-ast/nodes.js';
import { dynamicSuperopsPlugin, runRegisterPipeline } from '../src/pipeline/register.js';
import type { PipelineRecipe } from '../src/pipeline/presets.js';
import type { FeaturePlugin, RuntimeHooks } from '../src/pipeline/types.js';
import type { VmProgram } from '../src/runtime/types.js';
import { runVm } from '../src/runtime/vm.js';

const SEED = 11;
const RECIPE: PipelineRecipe = {
  version: 'v2',
  nodeCount: 1,
  fuse: true,
  dynamicSuperops: false,
};

interface Fixture {
  readonly name: string;
  readonly code: string;
}

const CORPUS: readonly Fixture[] = [
  {
    name: 'loop',
    code: 'let s = 0; for (let i = 0; i < 8; i++) s = (s + i) | 0; out = s;',
  },
  {
    name: 'try catch across nodes',
    code: `let x = 1;
try {
  for (let i = 0; i < 4; i++) { x = (x + i) | 0; if (x === 4) throw new RangeError('boom'); }
} catch (e) { x += e.message.length; }
out = x;`,
  },
  {
    name: 'finally ordering',
    code: `let x = 0;
try {
  for (let i = 0; i < 3; i++) { x = (x + i) | 0; if (x === 3) throw new Error('stop'); }
} catch (e) { x += 10; } finally { x += 100; }
out = x;`,
  },
  {
    name: 'closure and class',
    code: `function counter() { let n = 0; return () => ++n; }
class Box { constructor(v) { this.v = v; } read() { return this.v; } }
const c = counter();
for (let i = 0; i < 3; i++) c();
out = c() + new Box(7).read();`,
  },
];

function lower(code: string): ModuleIR {
  const parsed = parseSync('mesh.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error(parsed.errors[0]?.message);
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function sandbox(): Record<string, unknown> {
  const box = Object.create(globalThis) as Record<string, unknown>;
  box.out = undefined;
  return box;
}

function flush(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function compile(code: string) {
  return runRegisterPipeline(lower(code), RECIPE, {
    seed: SEED,
    nodeCount: 3,
    slotPermutation: true,
    plugins: [dynamicSuperopsPlugin()],
  });
}

function runtimeOf(source: string): (
  id: number,
  args: readonly unknown[],
  thisValue?: unknown,
  env?: Record<string, unknown>,
) => unknown {
  return new Function(`${source}\nreturn __run;`)() as (
    id: number,
    args: readonly unknown[],
    thisValue?: unknown,
    env?: Record<string, unknown>,
  ) => unknown;
}

const globalRef = (name: string): JsExpr => ({
  kind: 'raw_prop',
  obj: { kind: 'global', name: 'globalThis' },
  prop: name,
});
const increment = (name: string): JsExpr => ({
  kind: 'assign',
  op: '=',
  target: globalRef(name),
  value: { kind: 'bin', op: '+', left: globalRef(name), right: { kind: 'lit', value: 1 } },
});
const expr = (value: JsExpr): JsStmt => ({ kind: 'expr', expr: value });

function nodeSwitchPlugin(): FeaturePlugin<void> {
  return {
    id: 'register-node-switch-probe',
    createRuntimeHooks(): RuntimeHooks {
      return {
        onNodeBeforeSwitch(): readonly JsStmt[] {
          return [expr(increment('__vmify_node_before'))];
        },
        onNodeAfterSwitch(): readonly JsStmt[] {
          return [expr(increment('__vmify_node_after'))];
        },
      };
    },
  };
}

describe('register mesh emitter (V2-4b)', () => {
  for (const fixture of CORPUS) {
    it(`matches the VM and oracle for ${fixture.name}`, async () => {
      const module = lower(fixture.code);
      const pipeline = compile(fixture.code);
      expect(pipeline.compilation.functions[0]?.nodes.length ?? 0).toBeGreaterThan(1);
      expect(validateRegisterProgram(pipeline.compilation.program)).toEqual([]);

      const source = emitRegisterRuntime(pipeline.compilation.program, { runtimeFnName: '__run' });
      const parsed = parseSync('mesh-out.mjs', source, { sourceType: 'module' });
      expect(parsed.errors).toEqual([]);

      const oracleBox = sandbox();
      const oracleValue = await runOracle(module, 0, [], { globals: oracleBox });
      await flush();

      const vmBox = sandbox();
      const vmValue = await runVm(pipeline.compilation.program, 0, [], { globals: vmBox });
      await flush();

      const emitBox = sandbox();
      const run = runtimeOf(source);
      const emitted = await run(0, [], undefined, emitBox);
      await flush();

      expect(oracleBox.out).toBe(vmBox.out);
      expect(emitted).toBe(vmValue);
      expect(emitBox.out).toBe(vmBox.out);
      expect(oracleValue).toBe(vmValue);
    });
  }

  it('records a per-node permutation and uses MESH_JUMP', () => {
    const pipeline = compile(CORPUS[0]!.code);
    const fn = pipeline.compilation.program.functions[0]!;
    expect(fn.nodes?.length).toBeGreaterThan(1);
    const layouts = fn.nodes!.map((node) => node.permutation ?? []);
    expect(layouts.every((layout) => layout.length === fn.slotCount)).toBe(true);
    expect(new Set(layouts.map((layout) => layout.join(','))).size).toBeGreaterThan(1);
    const source = emitRegisterRuntime(pipeline.compilation.program, { runtimeFnName: '__run' });
    expect(source).toMatch(/n:\s*\[/);
  });

  it('moves a cross-node catch into the owner node and remaps slots', async () => {
    const program: VmProgram = {
      functions: [
        {
          code: new Uint16Array([Op.CONST, 0, 0, Op.THROW, 0]),
          consts: [42],
          slotCount: 2,
          paramCount: 0,
          capturedSlots: [],
          blocks: [{ id: 0, offset: 0 }],
          handlers: [
            { tryStart: 0, tryEnd: 0, catchOffset: 0, catchSlot: 1, catchNode: 1 },
          ],
          nodes: [
            {
              nodeId: 0,
              code: new Uint16Array([Op.CONST, 0, 0, Op.THROW, 0]),
              consts: [42],
              blocks: [{ id: 0, offset: 0 }],
              handlers: [
                { tryStart: 0, tryEnd: 0, catchOffset: 0, catchSlot: 1, catchNode: 1 },
              ],
              permutation: [0, 1],
            },
            {
              nodeId: 1,
              code: new Uint16Array([Op.RET, 1]),
              consts: [],
              blocks: [{ id: 0, offset: 0 }],
              handlers: [],
              permutation: [1, 0],
            },
          ],
        },
      ],
    };
    expect(validateRegisterProgram(program)).toEqual([]);
    const vmValue = await runVm(program, 0, []);
    const source = emitRegisterRuntime(program, { runtimeFnName: '__run' });
    const run = runtimeOf(source);
    expect(await run(0, [])).toBe(vmValue);
    expect(vmValue).toBe(42);
  });

  it('invokes node switch hooks around each mesh jump', async () => {
    (globalThis as Record<string, unknown>).__vmify_node_before = 0;
    (globalThis as Record<string, unknown>).__vmify_node_after = 0;
    const pipeline = runRegisterPipeline(lower(CORPUS[0]!.code), RECIPE, {
      seed: SEED,
      nodeCount: 3,
      slotPermutation: true,
      plugins: [dynamicSuperopsPlugin(), nodeSwitchPlugin()],
    });
    const source = emitRegisterRuntime(pipeline.compilation.program, {
      runtimeFnName: '__run',
      hooks: pipeline.hooks,
    });
    const box = sandbox();
    await runtimeOf(source)(0, [], undefined, box);
    const before = Number((globalThis as Record<string, unknown>).__vmify_node_before);
    const after = Number((globalThis as Record<string, unknown>).__vmify_node_after);
    expect(before).toBeGreaterThan(0);
    expect(after).toBe(before);
  });

  it('is deterministic for the same seed and changes with another seed', () => {
    const first = emitRegisterRuntime(compile(CORPUS[0]!.code).compilation.program, {
      runtimeFnName: '__run',
    });
    const second = emitRegisterRuntime(compile(CORPUS[0]!.code).compilation.program, {
      runtimeFnName: '__run',
    });
    expect(second).toBe(first);

    const other = runRegisterPipeline(lower(CORPUS[0]!.code), RECIPE, {
      seed: SEED + 1,
      nodeCount: 3,
      slotPermutation: true,
      plugins: [dynamicSuperopsPlugin()],
    });
    const changed = emitRegisterRuntime(other.compilation.program, { runtimeFnName: '__run' });
    expect(changed).not.toBe(first);
  });
});
