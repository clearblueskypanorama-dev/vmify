import { describe, expect, it } from 'vitest';
import { prepareIR, synthesizeFromIR } from '../src/prepared.js';

/**
 * `V2-2` selective frontend: one parse, one ModuleIR, one shared constant pool.
 * Target ids are stable entries and the old per-target factory wrapper is gone.
 */

const SOURCE = `
let calls = 0;
function outerValue() {
  calls++;
  return 40;
}
function addTwo(x) {
  "use vmify";
  return x + 2;
}
const named = function named(n) {
  "use vmify";
  return n <= 0 ? 0 : n + named(n - 1);
};
function readsOuter() {
  "use vmify";
  return outerValue() + addTwo(1);
}
globalThis.__v2_selective = [addTwo(2), named(3), readsOuter(), calls];
`;

function run(code: string): void {
  new Function(code)();
}

describe('selective single module (V2-2)', () => {
  it('lowers every target into one module with stable entries', () => {
    const prepared = prepareIR(SOURCE, { mode: 'selective' });
    expect(prepared.schemaVersion).toBe(3);
    expect(prepared.targets).toHaveLength(3);
    expect(prepared.module.functions[0]?.name).toBe('<module>');
    expect(prepared.module.entries).toHaveLength(3);
    expect(prepared.targets.map((target) => target.entryFnId)).toEqual(
      prepared.module.entries?.map((entry) => entry.fnId),
    );
    for (const target of prepared.targets) {
      expect(target.entryFnId).toBeGreaterThan(0);
    }
  });

  it('keeps outer bindings in the env bridge and drops the factory wrapper', () => {
    const prepared = prepareIR(SOURCE, { mode: 'selective' });
    const addTwo = prepared.targets.find((target) => target.name === 'addTwo')!;
    const named = prepared.targets.find((target) => target.name === 'named')!;
    const readsOuter = prepared.targets.find((target) => target.name === 'readsOuter')!;
    expect(addTwo.capturedOuter).toEqual([]);
    expect(named.capturedOuter).toEqual([]);
    expect(readsOuter.capturedOuter.map((binding) => binding.name)).toContain('outerValue');

    const result = synthesizeFromIR(prepared, { preset: 'balanced', seed: 1 });
    expect(result.metadata.profile.dynamicSuperops).toBe(true);
    expect(result.code).not.toContain('__vmify_factory');
    run(result.code);
    expect((globalThis as { __v2_selective?: unknown }).__v2_selective).toEqual([4, 6, 43, 1]);
    delete (globalThis as { __v2_selective?: unknown }).__v2_selective;
  });

  it('preserves target semantics across presets and packaging', () => {
    for (const preset of ['fast', 'balanced', 'hardened'] as const) {
      const prepared = prepareIR(SOURCE, { mode: 'selective' });
      const result = synthesizeFromIR(prepared, { preset, seed: 2, packaging: 'literal' });
      expect(result.metadata.pipelineVersion).toBe(
        preset === 'fast' || preset === 'balanced' ? 'v2' : 'legacy',
      );
      run(result.code);
      expect((globalThis as { __v2_selective?: unknown }).__v2_selective).toEqual([4, 6, 43, 1]);
      delete (globalThis as { __v2_selective?: unknown }).__v2_selective;
    }
  });
});
