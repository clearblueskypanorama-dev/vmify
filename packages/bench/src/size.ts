import { gzipSync } from 'node:zlib';
import { transformSync } from 'esbuild';

export interface SizeMetrics {
  rawBytes: number;
  minifiedBytes: number;
  minGzipBytes: number;
}

export interface ExpansionMetrics {
  original: SizeMetrics;
  runtimeOnly: SizeMetrics;
  bundleWithFn: SizeMetrics;
  payloadDeltaMinGzip: number;
  expansionRatio: number;
}

export function minifyCode(code: string): string {
  return transformSync(code, {
    loader: 'js',
    minify: true,
    target: 'es2022',
    format: 'esm',
  }).code;
}

export function measureCodeSize(code: string): SizeMetrics {
  const rawBytes = Buffer.byteLength(code, 'utf8');
  const minified = minifyCode(code);
  const minifiedBuf = Buffer.from(minified, 'utf8');
  const gzippedBuf = gzipSync(minifiedBuf, { level: 9 });

  return {
    rawBytes,
    minifiedBytes: minifiedBuf.byteLength,
    minGzipBytes: gzippedBuf.byteLength,
  };
}

/**
 * Per BENCH_GATES.md §1:
 * ExpansionRatio(fn) = (size_min_gzip(bundle_with_fn) - size_min_gzip(runtime_only))
 *                      / size_min_gzip(original_fn)
 */
export function computeExpansionMetrics(
  originalFnCode: string,
  runtimeOnlyCode: string,
  bundleWithFnCode: string,
): ExpansionMetrics {
  const original = measureCodeSize(originalFnCode);
  const runtimeOnly = measureCodeSize(runtimeOnlyCode);
  const bundleWithFn = measureCodeSize(bundleWithFnCode);
  const payloadDeltaMinGzip = bundleWithFn.minGzipBytes - runtimeOnly.minGzipBytes;
  const expansionRatio =
    original.minGzipBytes > 0 ? payloadDeltaMinGzip / original.minGzipBytes : 0;

  return {
    original,
    runtimeOnly,
    bundleWithFn,
    payloadDeltaMinGzip,
    expansionRatio,
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(2)} KB`;
}
