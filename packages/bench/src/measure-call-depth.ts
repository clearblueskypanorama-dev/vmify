import { pathToFileURL } from 'node:url';
import { DEFAULT_MAX_CALL_DEPTH } from '@vmify/core';

/**
 * Empirically measures V8 native recursion call-stack limits per RUNTIME_CONTRACT.md §2.2.
 * The configured default must be at least the measured maximum, not 0.8x of it.
 */

export interface DepthMeasurement {
  label: string;
  maxDepth: number;
}

export function measureSimpleRecursionDepth(): number {
  let depth = 0;
  function recurse(n: number): number {
    depth = n;
    return recurse(n + 1);
  }
  try {
    recurse(1);
  } catch (err) {
    if (!(err instanceof RangeError)) {
      throw err;
    }
  }
  return depth;
}

export function measureFramedRecursionDepth(): number {
  let depth = 0;
  function recurse(a: number, b: number, c: number): number {
    depth = a;
    const x = (a + b) | 0;
    const y = (b ^ c) | 0;
    return recurse(a + 1, x, y);
  }
  try {
    recurse(1, 2, 3);
  } catch (err) {
    if (!(err instanceof RangeError)) {
      throw err;
    }
  }
  return depth;
}

export function collectDepthMeasurements(): DepthMeasurement[] {
  const simple = measureSimpleRecursionDepth();
  const framed = measureFramedRecursionDepth();
  return [
    {
      label: 'simple 1-arg recursion',
      maxDepth: simple,
    },
    {
      label: '3-arg + 2-local recursion',
      maxDepth: framed,
    },
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const measurements = collectDepthMeasurements();
  console.log(`=== Native V8 Call Stack Depth Probe (Node ${process.version}) ===`);
  console.table(measurements);
  console.log(`Configured DEFAULT_MAX_CALL_DEPTH: ${DEFAULT_MAX_CALL_DEPTH}`);
}
