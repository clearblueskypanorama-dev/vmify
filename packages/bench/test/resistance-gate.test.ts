import { describe, expect, it } from 'vitest';
import { isa, obfuscate, runtime } from '@vmify/core';
import { compilePresetProgram, HOT_SOURCE } from '../src/preset-gate.js';
import { measureAstSimilarity, measurePayloadEntropy } from '../src/resistance.js';

describe('M3.3 static resistance gate', () => {
  it('keeps two-seed AST shingle similarity under the pinned ceiling', () => {
    const first = obfuscate(HOT_SOURCE, { preset: 'hardened', mode: 'full', seed: 1 }).code;
    const second = obfuscate(HOT_SOURCE, { preset: 'hardened', mode: 'full', seed: 2 }).code;
    const similarity = measureAstSimilarity(first, second);
    // Pinned from the hardened M3.3 measurement (0.940 / 0.913) plus margin.
    expect(similarity.overall).toBeLessThanOrEqual(0.96);
    expect(similarity.dispatcher).toBeLessThanOrEqual(0.94);
  });

  it('keeps the packed payload above 7.0 bits/byte', () => {
    const program = compilePresetProgram(HOT_SOURCE, 'hardened', 1, {
      dynamicSuperops: true,
    }).program;
    const maps = isa.buildEngineMaps(1);
    const sealed = runtime.sealProgramNodes(isa.remapProgramOpcodes(program, maps));
    expect(measurePayloadEntropy(sealed, 1)).toBeGreaterThanOrEqual(7.0);
  });
});
