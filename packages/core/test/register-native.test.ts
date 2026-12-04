import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { emitRegisterRuntime } from '../src/arch/register/emitter.js';
import { validateRegisterProgram } from '../src/arch/register/validator.js';
import type { ModuleIR } from '../src/ir/types.js';
import { lowerProgram } from '../src/ir/lower.js';
import { runOracle } from '../src/ir/oracle.js';
import type { JsExpr, JsStmt } from '../src/js-ast/nodes.js';
import { dynamicSuperopsPlugin, runRegisterPipeline } from '../src/pipeline/register.js';
import type { PipelineRecipe } from '../src/pipeline/presets.js';
import type { FeaturePlugin, RuntimeHooks } from '../src/pipeline/types.js';
import { runVm } from '../src/runtime/vm.js';

const SEED = 7;
const RECIPE: PipelineRecipe = {
  version: 'v2',
  nodeCount: 1,
  fuse: true,
  dynamicSuperops: false,
};

const LOOP = 'let s = 0; for (let i = 0; i < 8; i++) s = (s + i) | 0; out = s;';

function lower(code: string): ModuleIR {
  const parsed = parseSync('native.mjs', code, { sourceType: 'module', preserveParens: false });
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

const globalRef = (name: string): JsExpr => ({
  kind: 'raw_prop',
  obj: { kind: 'global', name: 'globalThis' },
  prop: name,
});
const lit = (value: number): JsExpr => ({ kind: 'lit', value });
const increment = (name: string): JsExpr => ({
  kind: 'assign',
  op: '=',
  target: globalRef(name),
  value: { kind: 'bin', op: '+', left: globalRef(name), right: lit(1) },
});
const expr = (value: JsExpr): JsStmt => ({ kind: 'expr', expr: value });

function hookPlugin(): FeaturePlugin<void> {
  return {
    id: 'register-hook-probe',
    createRuntimeHooks(): RuntimeHooks {
      return {
        emitTopLevelInit(): readonly JsStmt[] {
          return [expr({ kind: 'assign', op: '=', target: globalRef('__vmify_ast'), value: lit(1) })];
        },
        transformProgramAst(stmts): readonly JsStmt[] {
          return stmts;
        },
        extraFrameProperties(): readonly { readonly key: string; readonly value: JsExpr }[] {
          return [{ key: 'probe', value: lit(1) }];
        },
        onFrameEnter(): readonly JsStmt[] {
          return [expr(increment('__vmify_enter'))];
        },
        onFrameRelease(): readonly JsStmt[] {
          return [expr(increment('__vmify_release'))];
        },
        wrapConstRead:
          (next) =>
          (frame, index) => ({
            kind: 'seq',
            exprs: [increment('__vmify_const_hits'), next(frame, index)],
          }),
        wrapInt32Binary:
          (next) =>
          (op, lhs, rhs, ctx) => ({
            kind: 'seq',
            exprs: [increment('__vmify_i32_hits'), next(op, lhs, rhs, ctx)],
          }),
      };
    },
  };
}

function count(name: string): number {
  return Number((globalThis as Record<string, unknown>)[name] ?? 0);
}

function reset(keys: readonly string[]): void {
  for (const key of keys) (globalThis as Record<string, unknown>)[key] = 0;
}

describe('native register arms (V2-4a)', () => {
  it('emits mined dynamic superops and matches the VM', async () => {
    const module = lower(LOOP);
    const pipeline = runRegisterPipeline(module, RECIPE, {
      seed: SEED,
      plugins: [dynamicSuperopsPlugin()],
    });
    expect(pipeline.compilation.program.superops?.length ?? 0).toBeGreaterThan(0);
    expect(validateRegisterProgram(pipeline.compilation.program)).toEqual([]);

    const source = emitRegisterRuntime(pipeline.compilation.program, { runtimeFnName: '__run' });
    const run = new Function(`${source}\nreturn __run;`)() as (
      id: number,
      args: readonly unknown[],
      thisValue?: unknown,
      env?: Record<string, unknown>,
    ) => unknown;
    const parsed = parseSync('native-out.mjs', source, { sourceType: 'module' });
    expect(parsed.errors).toEqual([]);

    const nativeBox = sandbox();
    new Function(LOOP)();
    const nativeOut = (globalThis as Record<string, unknown>).out;
    delete (globalThis as Record<string, unknown>).out;

    const vmBox = sandbox();
    const vmValue = await runVm(pipeline.compilation.program, 0, [], { globals: vmBox });
    expect(vmBox.out).toBe(nativeOut);

    const emitBox = sandbox();
    const emitted = await run(0, [], undefined, emitBox);
    await flush();
    expect(emitted).toBe(vmValue);
    expect(emitBox.out).toBe(nativeOut);
  });

  it('routes constants, Int32 math and frame lifecycle through hooks', async () => {
    reset([
      '__vmify_ast',
      '__vmify_enter',
      '__vmify_release',
      '__vmify_const_hits',
      '__vmify_i32_hits',
    ]);
    const module = lower(LOOP);
    const pipeline = runRegisterPipeline(module, RECIPE, {
      seed: SEED,
      plugins: [dynamicSuperopsPlugin(), hookPlugin()],
    });
    const source = emitRegisterRuntime(pipeline.compilation.program, {
      runtimeFnName: '__run',
      hooks: pipeline.hooks,
    });
    const run = new Function(`${source}\nreturn __run;`)() as (
      id: number,
      args: readonly unknown[],
      thisValue?: unknown,
      env?: Record<string, unknown>,
    ) => unknown;

    const box = sandbox();
    await run(0, [], undefined, box);
    await flush();

    expect(box.out).toBe(28);
    expect(count('__vmify_ast')).toBe(1);
    expect(count('__vmify_const_hits')).toBeGreaterThan(0);
    expect(count('__vmify_i32_hits')).toBeGreaterThan(0);
    expect(count('__vmify_enter')).toBeGreaterThan(0);
    expect(count('__vmify_release')).toBe(count('__vmify_enter'));
    reset([
      '__vmify_ast',
      '__vmify_enter',
      '__vmify_release',
      '__vmify_const_hits',
      '__vmify_i32_hits',
    ]);
  });
});
