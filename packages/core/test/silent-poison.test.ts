import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { emitRegisterRuntime } from '../src/arch/register/emitter.js';
import { handlerMbaPlugin } from '../src/features/handler-mba/index.js';
import { integritySealPlugin } from '../src/features/integrity-seal/index.js';
import { keyBlindingPlugin } from '../src/features/key-blinding/index.js';
import { nodePoolPlugin } from '../src/features/node-pool/index.js';
import { buildEngineMaps } from '../src/isa/maps.js';
import { remapProgramOpcodes } from '../src/isa/remap.js';
import { lowerProgram } from '../src/ir/lower.js';
import { applyRolling } from '../src/mesh/rolling.js';
import { deriveSubSeed } from '../src/mutation/seed.js';
import { buildBlindedStringTable, createStringPalette } from '../src/pack/blind.js';
import { packProgram, unpackProgram } from '../src/pack/index.js';
import { compilePresetModule } from '../src/pipeline/compile.js';
import type { BundleArtifact } from '../src/pipeline/types.js';
import { analyzeProgram } from '../src/runtime/analysis.js';
import { computeNodeKeys } from '../src/runtime/integrity.js';
import { applyPoisoning } from '../src/runtime/poisoning.js';
import { DEFAULT_MAX_RESIDENT_NODES, sealProgramNodes } from '../src/runtime/pool.js';
import type { VmProgram } from '../src/runtime/types.js';

const SEED = 3;
const SOURCE = 'globalThis.__poison_out = 21;';

function moduleOf(code: string) {
  const parsed = parseSync('poison.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error('fixture does not parse');
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function build() {
  const compiled = compilePresetModule(moduleOf(SOURCE), {
    preset: 'hardened',
    seed: SEED,
    nodeCount: 1,
  });
  const profile = compiled.profile;
  const rolled = applyRolling(compiled.program, {
    seed: SEED,
    enabled: true,
    hotEngines: compiled.hotEngines ?? [],
    ...(compiled.hotNodes === undefined ? {} : { hotNodes: compiled.hotNodes }),
  });
  const analysis = analyzeProgram(rolled);
  const maps = buildEngineMaps(SEED, {
    engineCount: compiled.engineCount ?? profile.maxEngines,
    operandPermutation: profile.operandPermutation,
    mergedHandlers: profile.mergedHandlers,
  });
  const physical = remapProgramOpcodes(rolled, maps, { seed: SEED });
  const sealed = sealProgramNodes(physical);
  const poisoned = applyPoisoning(sealed, {
    seed: SEED,
    constRecord: profile.constRecord,
  });
  const palette = createStringPalette(buildBlindedStringTable(poisoned, SEED).keys());
  return { profile, analysis, maps, poisoned, palette };
}

function emit(
  program: VmProgram,
  analysis: ReturnType<typeof analyzeProgram>,
  maps: ReturnType<typeof buildEngineMaps>,
  profile: ReturnType<typeof build>['profile'],
  palette: string,
  tamper: 'degrade' | 'passive' | 'trap',
): string {
  const options = {
    mode: 'utf16' as const,
    seed: SEED,
    perCall: false,
    recordConst: true,
    zeroIntrinsicCore: true,
  };
  const artifact: BundleArtifact = {
    nodes: [],
    superops: program.superops ?? [],
    metadata: new Map(),
    program,
  };
  const keyBlinding = keyBlindingPlugin(options).createRuntimeHooks!(options, artifact);
  const integrityOptions = { tamper, seal: true, rolling: true };
  const integrity = integritySealPlugin(integrityOptions).createRuntimeHooks!(
    integrityOptions,
    artifact,
  );
  const nodePoolOptions = {
    seal: true,
    tamper,
    rolling: true,
    maxResidentNodes: DEFAULT_MAX_RESIDENT_NODES,
  };
  const nodePool = nodePoolPlugin(nodePoolOptions).createRuntimeHooks!(
    nodePoolOptions,
    artifact,
  );
  const handlerOptions = { seed: SEED };
  const handlerMba = handlerMbaPlugin(handlerOptions).createRuntimeHooks!(
    handlerOptions,
    artifact,
  );
  return emitRegisterRuntime(program, {
    runtimeFnName: '__run',
    seed: SEED,
    analysis,
    maps,
    zeroIntrinsicCore: true,
    captureIntrinsics: true,
    dispatcherTopology: 'polymorphic',
    stringBlinding: 'utf16',
    palette,
    maxResidentNodes: DEFAULT_MAX_RESIDENT_NODES,
    hooks: [keyBlinding, integrity, nodePool, handlerMba],
    ...(profile.mergedHandlers ? { mergedHandlers: true } : {}),
    tamper,
  });
}

type Runtime = (
  id: number,
  args: readonly unknown[],
  thisValue?: unknown,
  env?: Record<string, unknown>,
) => unknown;

function runtimeOf(source: string): Runtime {
  return new Function(`${source}\nreturn __run;`)() as Runtime;
}

function reset(): void {
  (globalThis as Record<string, unknown>).__poison_out = undefined;
}

function tamperConst(program: VmProgram): VmProgram {
  return {
    ...program,
    functions: program.functions.map((fn) => {
      if (fn.nodes === undefined || fn.nodes.length === 0) return fn;
      const nodes = fn.nodes.map((node, index) =>
        index === 0 && node.consts.length > 0
          ? { ...node, consts: node.consts.map(() => 777) }
          : node,
      );
      return { ...fn, nodes, code: nodes[0]!.code };
    }),
  };
}

describe('silent poisoning (V2-8c c-3)', () => {
  it('derives rk from H_full and keeps H_full-sensitive to consts', () => {
    const { poisoned } = build();
    const target = poisoned.functions.find((fn) => fn.expectedHash !== undefined);
    expect(target).toBeDefined();
    expect(target!.rootKey).toBe(
      ((deriveSubSeed(SEED, `rk:${String(poisoned.functions.indexOf(target!))}:0`) ^
        target!.expectedHash!) >>>
        0),
    );

    const before = computeNodeKeys(target!.nodes!, target!.chaos);
    const tampered = tamperConst(poisoned).functions[
      poisoned.functions.indexOf(target!)
    ]!;
    const repoisened = applyPoisoning(
      { ...poisoned, functions: poisoned.functions.map((fn) => (fn === target ? tampered : fn)) },
      { seed: SEED, constRecord: true },
    ).functions[poisoned.functions.indexOf(target!)]!;
    expect(repoisened.expectedHash).not.toBe(target!.expectedHash);
    expect(computeNodeKeys(repoisened.nodes!, repoisened.chaos)).toEqual(before);
  });

  it('omits o.d and fn.eh from the degrade wire', () => {
    const { poisoned, palette } = build();
    const packed = packProgram(poisoned, {
      seed: SEED,
      stringBlinding: 'utf16',
      palette,
      omitDigest: true,
    });
    const restored = unpackProgram(packed, { palette: palette.chars });
    for (const fn of restored.functions) {
      expect(fn.expectedHash).toBeUndefined();
      for (const node of fn.nodes ?? []) expect(node.digest).toBeUndefined();
    }

    const full = unpackProgram(
      packProgram(poisoned, { seed: SEED, stringBlinding: 'utf16', palette }),
      { palette: palette.chars },
    );
    expect(full.functions.some((fn) => fn.expectedHash !== undefined)).toBe(true);
    expect(
      full.functions.some((fn) => fn.nodes?.some((node) => node.digest !== undefined) === true),
    ).toBe(true);
  });

  it('runs untampered bundles and silently poisons under degrade', () => {
    const { profile, analysis, maps, poisoned, palette } = build();
    const entry = poisoned.functions.findIndex((fn) => fn.expectedHash !== undefined);
    expect(entry).toBeGreaterThanOrEqual(0);

    reset();
    const correct = runtimeOf(emit(poisoned, analysis, maps, profile, palette.chars, 'degrade'));
    expect(correct(entry, [])).toBeUndefined();
    expect((globalThis as Record<string, unknown>).__poison_out).toBe(21);

    reset();
    const passiveCorrect = runtimeOf(
      emit(poisoned, analysis, maps, profile, palette.chars, 'passive'),
    );
    passiveCorrect(entry, []);
    expect((globalThis as Record<string, unknown>).__poison_out).toBe(21);

    const tampered = tamperConst(poisoned);
    expect(() =>
      runtimeOf(emit(tampered, analysis, maps, profile, palette.chars, 'passive'))(
        entry,
        [],
      ),
    ).toThrow(/integrity/);

    reset();
    const degrade = runtimeOf(emit(tampered, analysis, maps, profile, palette.chars, 'degrade'));
    let message = '';
    try {
      degrade(entry, []);
    } catch (error) {
      message = String(error);
    }
    expect(message).not.toMatch(/integrity/);
    if (message === '') {
      expect((globalThis as Record<string, unknown>).__poison_out).not.toBe(21);
    }
  });
});
