import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { emitRegisterRuntime } from '../src/arch/register/emitter.js';
import { integritySealPlugin } from '../src/features/integrity-seal/index.js';
import { keyBlindingPlugin } from '../src/features/key-blinding/index.js';
import { nodePoolPlugin } from '../src/features/node-pool/index.js';
import { perCallLutPlugin } from '../src/features/per-call-lut/index.js';
import { lowerProgram } from '../src/ir/lower.js';
import { deriveSubSeed } from '../src/mutation/seed.js';
import type { BundleArtifact } from '../src/pipeline/types.js';
import type { PipelineRecipe } from '../src/pipeline/presets.js';
import { runRegisterPipeline } from '../src/pipeline/register.js';
import { DEFAULT_MAX_RESIDENT_NODES, sealProgramNodes } from '../src/runtime/pool.js';
import type { PerCallPolicy, PerCallStats, VmProgram } from '../src/runtime/types.js';

/**
 * `V2-0` safety net for the two defects confirmed before the v2 rewrite.
 *
 * 1. Merged `W,C` arms ignored per-call decoding and leaked mask objects.
 * 2. `_re`/`_xr` both popped the frame stack, so epoch cleanup never ran twice.
 */

const RECIPE: PipelineRecipe = {
  version: 'v2',
  nodeCount: 1,
  fuse: true,
  dynamicSuperops: false,
  slotPermutation: true,
  engines: true,
};

const POLICY: PerCallPolicy = {
  epochKey: deriveSubSeed(1, 'percall'),
  mode: 'utf16',
};

function lower(code: string) {
  const parsed = parseSync('v2-hotfix.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) {
    throw new Error(`fixture does not parse: ${parsed.errors[0]?.message}`);
  }
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function makeSandbox(): Record<string, unknown> {
  const sandbox = Object.create(globalThis) as Record<string, unknown>;
  sandbox.out = undefined;
  sandbox.__done = undefined;
  return sandbox;
}

function hasSealedNode(program: VmProgram): boolean {
  return program.functions.some((fn) => fn.nodes?.some((node) => node.sealed === true) === true);
}

interface EmittedRunner {
  (id: number, args: unknown[], thisValue: unknown, env?: unknown): unknown;
  perCallStats: () => PerCallStats;
}

function compile(code: string, nodeCount = 1): VmProgram {
  return runRegisterPipeline(lower(code), { ...RECIPE, nodeCount }, {
    seed: 1,
    nodeCount,
    slotPermutation: true,
    engines: true,
  }).compilation.program;
}

function emit(program: VmProgram, mergedHandlers: boolean): EmittedRunner {
  const options = {
    mode: POLICY.mode,
    seed: 1,
    perCall: true,
    recordConst: false,
    zeroIntrinsicCore: false,
  };
  const artifact: BundleArtifact = {
    nodes: [],
    superops: program.superops ?? [],
    metadata: new Map(),
    program,
  };
  const keyBlinding = keyBlindingPlugin(options).createRuntimeHooks!(options, artifact);
  const integrityOptions = {
    tamper: 'passive' as const,
    seal: hasSealedNode(program),
    rolling: false,
  };
  const integrity = integritySealPlugin(integrityOptions).createRuntimeHooks!(
    integrityOptions,
    artifact,
  );
  const nodePoolOptions = {
    seal: hasSealedNode(program),
    tamper: 'passive' as const,
    rolling: false,
    maxResidentNodes: DEFAULT_MAX_RESIDENT_NODES,
  };
  const nodePool = nodePoolPlugin(nodePoolOptions).createRuntimeHooks!(
    nodePoolOptions,
    artifact,
  );
  const perCallOptions = {
    mode: POLICY.mode,
    seed: 1,
    zeroIntrinsicCore: false,
  };
  const perCall = perCallLutPlugin(perCallOptions).createRuntimeHooks!(
    perCallOptions,
    artifact,
  );
  const code = emitRegisterRuntime(program, {
    runtimeFnName: '__v2_hotfix_run',
    seed: 1,
    stringBlinding: POLICY.mode,
    mergedHandlers,
    hooks: [keyBlinding, integrity, nodePool, perCall],
  });
  const factory = new Function(`${code}\nreturn __v2_hotfix_run;`) as () => EmittedRunner;
  return factory();
}

describe('v2 hotfix safety net (V2-0)', () => {
  it('decodes merged W,C constants under per-call decoding', () => {
    const code = `
      function f() {
        const s = "alpha";
        return s + shared + typeof other;
      }
      out = f();
    `;
    const runner = emit(compile(code), true);
    const globals = makeSandbox();
    globals.shared = '-omega';
    globals.other = 1;

    runner(0, [], undefined, globals);

    expect(globals.out).toBe('alpha-omeganumber');
    expect(runner.perCallStats().refCount).toBe(0);
    expect(runner.perCallStats().activeLuts).toBe(0);
  });

  it('releases the epoch when a sealed sync entry throws', () => {
    const code = `
      function boom(n) {
        let total = 0;
        for (let i = 0; i < n; i++) total += i;
        const s = "boom-string";
        throw new Error(s + total);
      }
      boom(3);
    `;
    const program = sealProgramNodes(compile(code, 4));
    expect(hasSealedNode(program)).toBe(true);
    const runner = emit(program, false);

    expect(() => runner(0, [], undefined, makeSandbox())).toThrow('boom-string3');
    expect(runner.perCallStats().refCount).toBe(0);
    expect(runner.perCallStats().activeLuts).toBe(0);
  });

  it('releases the epoch when an unsealed sync entry throws', () => {
    const code = `
      function boom() {
        const s = "plain-boom";
        throw new Error(s);
      }
      boom();
    `;
    const runner = emit(compile(code), false);

    expect(() => runner(0, [], undefined, makeSandbox())).toThrow('plain-boom');
    expect(runner.perCallStats().refCount).toBe(0);
    expect(runner.perCallStats().activeLuts).toBe(0);
  });

  it('releases the epoch when a sealed async entry rejects', async () => {
    const code = `
      async function boom(n) {
        let total = 0;
        for (let i = 0; i < n; i++) total += i;
        const s = "async-boom";
        throw new Error(s + total);
      }
      __done = boom(4);
    `;
    const program = sealProgramNodes(compile(code, 4));
    expect(hasSealedNode(program)).toBe(true);
    const runner = emit(program, false);
    const globals = makeSandbox();

    runner(0, [], undefined, globals);

    await expect(globals.__done as Promise<unknown>).rejects.toThrow('async-boom6');
    expect(runner.perCallStats().refCount).toBe(0);
    expect(runner.perCallStats().activeLuts).toBe(0);
  });
});
