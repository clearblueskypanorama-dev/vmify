import { performance } from 'node:perf_hooks';

export interface BenchOptions {
  warmupRuns?: number;
  samples?: number;
}

export interface BenchResult {
  name: string;
  samples: number;
  medianMs: number;
  meanMs: number;
  minMs: number;
  p95Ms: number;
  lastOutput: unknown;
}

export interface ComparisonRow {
  name: string;
  baselineMedianMs: number;
  candidateMedianMs: number;
  ratio: number;
}

function sorted(values: readonly number[]): number[] {
  return [...values].sort((a, b) => a - b);
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const s = sorted(values);
  const mid = Math.floor(s.length / 2);
  if (s.length % 2 === 1) {
    return s[mid] ?? 0;
  }
  return ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const s = sorted(values);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx] ?? 0;
}

export function runBenchmark(
  name: string,
  fn: () => unknown,
  options: BenchOptions = {},
): BenchResult {
  const warmupRuns = options.warmupRuns ?? 5;
  const samples = options.samples ?? 15;

  let lastOutput: unknown;
  for (let i = 0; i < warmupRuns; i++) {
    lastOutput = fn();
  }

  const timings: number[] = [];
  for (let i = 0; i < samples; i++) {
    const start = performance.now();
    lastOutput = fn();
    const elapsed = performance.now() - start;
    timings.push(elapsed);
  }

  const meanMs = timings.reduce((acc, v) => acc + v, 0) / timings.length;

  return {
    name,
    samples,
    medianMs: median(timings),
    meanMs,
    minMs: Math.min(...timings),
    p95Ms: percentile(timings, 95),
    lastOutput,
  };
}

export function compareToBaseline(
  baseline: BenchResult,
  candidate: BenchResult,
): ComparisonRow {
  const ratio =
    baseline.medianMs > 0 ? candidate.medianMs / baseline.medianMs : Number.POSITIVE_INFINITY;
  return {
    name: candidate.name,
    baselineMedianMs: baseline.medianMs,
    candidateMedianMs: candidate.medianMs,
    ratio,
  };
}
