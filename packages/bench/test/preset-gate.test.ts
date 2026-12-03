import { describe, expect, it } from 'vitest';
import { obfuscate, prepareIR } from '@vmify/core';
import { createArrayScanInput, kernelArrayScan, kernelIntHash } from '../src/kernels.js';
import {
  SELECTIVE_STUB_FIXTURE,
  assertSameSeedDeterminism,
  measureKeyExposure,
  measurePresetVm,
  measureSelectiveStubSize,
  measureSynthesisLatency,
  measureTwoSeedHamming,
} from '../src/preset-gate.js';

describe('M2.5 G-2 gates', () => {
  it('keeps the two-seed mesh hamming floors', () => {
    const report = measureTwoSeedHamming();
    expect(report.hopsCompared).toBeGreaterThan(0);
    expect(report.sealedCoverage).toBeGreaterThan(0.9);
    expect(report.sealedRatio).toBeGreaterThanOrEqual(0.4);
    expect(report.ticketRatio).toBeGreaterThanOrEqual(0.3);
    // A different seed must rewrite every overlapping chaos hop program.
    expect(report.progMutations).toBe(report.hopsCompared);
  });

  it('is deterministic per seed and across a JSON round trip', () => {
    const { code, roundTripCode } = assertSameSeedDeterminism();
    expect(code).toBe(
      obfuscate(SELECTIVE_STUB_FIXTURE, { preset: 'balanced', seed: 7 }).code,
    );
    expect(roundTripCode).toBe(code);
  });

  it('does not expose static property keys as plaintext output strings', () => {
    const { keys, exposed } = measureKeyExposure();
    expect(keys).toEqual(['__vmify_hot', 'imul', 'length']);
    expect(exposed).toEqual([]);
  });

  it('keeps the selective stub within the fixed size cap', () => {
    const { size } = measureSelectiveStubSize();
    expect(size.minifiedBytes).toBeLessThanOrEqual(16 * 1024);
    expect(size.minGzipBytes).toBeLessThanOrEqual(8 * 1024);
  });

  it('keeps synthesizeFromIR p95 under the fixed budget', () => {
    const prepared = prepareIR(SELECTIVE_STUB_FIXTURE);
    measureSynthesisLatency(
      prepared,
      Array.from({ length: 20 }, (_, index) => index + 100),
    );
    const { p50, p95 } = measureSynthesisLatency(
      prepared,
      Array.from({ length: 20 }, (_, index) => index + 1),
    );
    expect(p50).toBeGreaterThan(0);
    expect(p95).toBeLessThanOrEqual(15);
  });

  it('executes preset bytecode with the native kernel checksums', () => {
    const iterations = 2_000;
    const data = createArrayScanInput(iterations);
    const expectedIntHash = kernelIntHash(iterations);
    const expectedArrayScan = kernelArrayScan(data);
    for (const preset of ['fast', 'balanced', 'hardened'] as const) {
      const rows = measurePresetVm(preset, 1, { rounds: 2, iterations });
      const intHash = rows.find((row) => row.kernel === 'k-int-hash');
      const arrayScan = rows.find((row) => row.kernel === 'k-array-scan');
      expect(intHash?.checksum).toBe(expectedIntHash);
      expect(arrayScan?.checksum).toBe(expectedArrayScan);
      expect(intHash?.nsPerOp).toBeGreaterThan(0);
      expect(arrayScan?.nsPerOp).toBeGreaterThan(0);
    }
  }, 60_000);
});
