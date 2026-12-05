import { describe, expect, it } from 'vitest';
import { builtinFeaturePlugins } from '../src/features/registry.js';
import { resolveMeshProfile, type MeshProfile } from '../src/mesh/profile.js';
import { orderPlugins } from '../src/pipeline/runner.js';

function ids(profile: MeshProfile): string[] {
  return builtinFeaturePlugins(profile, 7)
    .map((plugin) => plugin.id)
    .sort();
}

describe('builtin feature registry (V2-8f)', () => {
  it('selects vertical plugins from the resolved profile', () => {
    expect(ids(resolveMeshProfile('fast'))).toEqual([]);
    expect(ids(resolveMeshProfile('balanced'))).toEqual([
      'integrity-seal',
      'key-blinding',
      'node-pool',
    ]);
    expect(ids(resolveMeshProfile('hardened'))).toEqual([
      'async-hop',
      'handler-mba',
      'integrity-seal',
      'key-blinding',
      'node-pool',
      'sync-fiber',
    ]);
  });

  it('declares feature dependencies for the deterministic runner', () => {
    const profile = resolveMeshProfile('hardened', {
      perCallDecode: true,
      runtimeSynthesis: true,
    });
    const byId = new Map(
      builtinFeaturePlugins(profile, 7).map((plugin) => [plugin.id, plugin]),
    );
    expect(byId.get('per-call-lut')?.requires).toEqual(['key-blinding']);
    expect(byId.get('node-pool')?.requires).toEqual(['integrity-seal']);
    expect(byId.get('runtime-synthesis')?.runAfter).toEqual(['handler-mba']);
    expect(byId.get('integrity-seal')?.runAfter).toEqual(['chaos-canopy']);
  });

  it('orders the vertical plugins deterministically', () => {
    const profile = resolveMeshProfile('hardened', {
      perCallDecode: true,
      runtimeSynthesis: true,
    });
    const first = orderPlugins(builtinFeaturePlugins(profile, 7)).map(
      (plugin) => plugin.id,
    );
    const second = orderPlugins(builtinFeaturePlugins(profile, 7)).map(
      (plugin) => plugin.id,
    );
    expect(second).toEqual(first);
    expect(first.indexOf('key-blinding')).toBeLessThan(first.indexOf('per-call-lut'));
    expect(first.indexOf('integrity-seal')).toBeLessThan(first.indexOf('node-pool'));
    expect(first.indexOf('handler-mba')).toBeLessThan(first.indexOf('runtime-synthesis'));
  });
});
