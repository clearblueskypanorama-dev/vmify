import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  createArrayScanInput,
  kernelArrayScan,
  kernelBranchFsm,
  kernelIntHash,
} from './kernels.js';
import { runBenchmark } from './runner.js';
import { formatBytes, measureCodeSize } from './size.js';

const arrayInput = createArrayScanInput(100_000);

const results = [
  runBenchmark('k-int-hash (native 1.0x)', () => kernelIntHash(100_000)),
  runBenchmark('k-array-scan (native 1.0x)', () => kernelArrayScan(arrayInput)),
  runBenchmark('k-branch-fsm (native 1.0x)', () => kernelBranchFsm(50_000)),
];

console.log('=== vmify Native JS Baseline (1.0x) ===');
console.log(`Runtime: Node.js ${process.version} (${process.arch})`);
console.table(
  results.map((r) => ({
    kernel: r.name,
    medianMs: Number(r.medianMs.toFixed(3)),
    meanMs: Number(r.meanMs.toFixed(3)),
    minMs: Number(r.minMs.toFixed(3)),
    p95Ms: Number(r.p95Ms.toFixed(3)),
    checksum: `0x${Number(r.lastOutput).toString(16)}`,
  })),
);

const here = dirname(fileURLToPath(import.meta.url));
const kernelsSource = readFileSync(join(here, 'kernels.ts'), 'utf8')
  .replace(/:\s*number/g, '')
  .replace(/:\s*Int32Array/g, '')
  .replace(/data\[i\]!/g, 'data[i]');
const size = measureCodeSize(kernelsSource);

console.log('\n=== Baseline Kernels Size (3-way) ===');
console.log(
  `raw: ${formatBytes(size.rawBytes)} | min: ${formatBytes(size.minifiedBytes)} | min+gzip(9): ${formatBytes(size.minGzipBytes)}`,
);
