import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_CALL_DEPTH } from '@vmify/core';
import {
  collectDepthMeasurements,
  compareToBaseline,
  computeExpansionMetrics,
  createArrayScanInput,
  kernelArrayScan,
  kernelBranchFsm,
  kernelIntHash,
  measureCodeSize,
  runBenchmark,
} from '../src/index.js';
import { runOxcScopeSpike } from '../src/spike-oxc-scope.js';

describe('@vmify/bench Phase 0 G-0 harness', () => {
  it('runs deterministic native baseline kernels and computes ratios', () => {
    const arr = createArrayScanInput(1_000);
    const b1 = runBenchmark('int-hash', () => kernelIntHash(1_000), {
      warmupRuns: 2,
      samples: 5,
    });
    const b2 = runBenchmark('array-scan', () => kernelArrayScan(arr), {
      warmupRuns: 2,
      samples: 5,
    });
    const b3 = runBenchmark('branch-fsm', () => kernelBranchFsm(1_000), {
      warmupRuns: 2,
      samples: 5,
    });

    expect(b1.medianMs).toBeGreaterThanOrEqual(0);
    expect(b2.medianMs).toBeGreaterThanOrEqual(0);
    expect(b3.medianMs).toBeGreaterThanOrEqual(0);
    // Deterministic checksum check
    expect(b1.lastOutput).toBe(kernelIntHash(1_000));
    expect(b2.lastOutput).toBe(kernelArrayScan(arr));
    expect(b3.lastOutput).toBe(kernelBranchFsm(1_000));

    const cmp = compareToBaseline(b1, b1);
    expect(cmp.ratio).toBeCloseTo(1, 5);
  });

  it('measures raw, minified, min+gzip(9) sizes and per-function expansion ratio', () => {
    const originalFn = `export function sum(arr) { let total = 0; for (let i = 0; i < arr.length; i++) { total += arr[i]; } return total; }`;
    const runtimeOnly = `const vm = (bc) => { let pc = 0; return bc[pc]; };`;
    const bundleWithFn = `${runtimeOnly}\nexport function sum(arr) { return vm([arr.length, 1, 2, 3, 4, 5, 6, 7, 8]); }`;

    const size = measureCodeSize(originalFn);
    expect(size.rawBytes).toBeGreaterThan(0);
    expect(size.minifiedBytes).toBeGreaterThan(0);
    expect(size.minifiedBytes).toBeLessThanOrEqual(size.rawBytes);
    expect(size.minGzipBytes).toBeGreaterThan(0);

    const exp = computeExpansionMetrics(originalFn, runtimeOnly, bundleWithFn);
    expect(exp.payloadDeltaMinGzip).toBe(
      exp.bundleWithFn.minGzipBytes - exp.runtimeOnly.minGzipBytes,
    );
    expect(Number.isFinite(exp.expansionRatio)).toBe(true);
  });

  it('measures native V8 call stack depth and validates the default is at least the measured maximum', () => {
    const measurements = collectDepthMeasurements();
    expect(measurements).toHaveLength(2);
    const measuredMax = Math.max(...measurements.map((m) => m.maxDepth));
    for (const m of measurements) {
      expect(m.maxDepth).toBeGreaterThan(1000);
    }
    expect(DEFAULT_MAX_CALL_DEPTH).toBeGreaterThanOrEqual(measuredMax);
  });

  it('verifies N-12 oxc-parser scope/TDZ/binding spike results', () => {
    const report = runOxcScopeSpike();
    expect(report.directiveSupported).toBe(true);
    expect(report.detectedDirectives).toContain('use strict');
    expect(report.detectedDirectives).toContain('use vmify');
    expect(report.staticExportsCount).toBe(2);
    expect(report.hasScopeOrSymbolMetadata).toBe(false);
    expect(report.conclusion).toBe('CUSTOM_SCOPE_PASS_REQUIRED');
    expect(report.semanticErrorsWithFlagTrue.duplicateLet.length).toBeGreaterThan(0);
    expect(report.semanticErrorsWithFlagTrue.tdzAccessStaticError.length).toBe(0);
  });
});
