/**
 * Official Phase 1 G-1 benchmark kernels (native JS 1.0x baselines) per BENCH_GATES.md §2.1:
 * 1. k-int-hash   : Integer/bitwise intensive loop (FNV-1a + mixing rounds, 100k iterations)
 * 2. k-array-scan : Array traversal & conditional accumulation loop (100k elements)
 * 3. k-branch-fsm : Branch-heavy finite state machine loop (50k transitions)
 */

export function kernelIntHash(iterations = 100_000, seed = 0x811c9dc5): number {
  let h = seed | 0;
  for (let i = 0; i < iterations; i = (i + 1) | 0) {
    h = (h ^ ((i * 2654435761) | 0)) | 0;
    h = Math.imul(h, 0x01000193);
    h = (h ^ (h >>> 16)) | 0;
    h = ((h << 7) | (h >>> 25)) | 0;
  }
  return h >>> 0;
}

export function createArrayScanInput(length = 100_000): Int32Array {
  const arr = new Int32Array(length);
  let x = 123456789;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    arr[i] = x | 0;
  }
  return arr;
}

export function kernelArrayScan(data: Int32Array): number {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < data.length; i++) {
    const v = data[i]!;
    if ((v & 1) === 0) {
      sum = (sum + v) | 0;
      count = (count + 1) | 0;
    } else if (v > 0) {
      sum = (sum - (v >> 2)) | 0;
    } else {
      sum = (sum ^ v) | 0;
    }
  }
  return (sum ^ count) >>> 0;
}

export function kernelBranchFsm(transitions = 50_000, initialSeed = 0x13579bdf): number {
  let state = 0;
  let acc = initialSeed | 0;
  for (let i = 0; i < transitions; i = (i + 1) | 0) {
    const token = (acc ^ i) & 7;
    if (state === 0) {
      if (token < 3) {
        acc = (acc + 17) | 0;
        state = 1;
      } else if (token < 6) {
        acc = (acc ^ 0x55aa) | 0;
        state = 2;
      } else {
        acc = (acc - 9) | 0;
        state = 3;
      }
    } else if (state === 1) {
      if ((token & 1) === 0) {
        acc = ((acc << 3) ^ token) | 0;
        state = 2;
      } else {
        acc = (acc + (i & 255)) | 0;
        state = 0;
      }
    } else if (state === 2) {
      if (token === 0 || token === 7) {
        acc = (acc ^ (acc >>> 5)) | 0;
        state = 3;
      } else {
        acc = (acc + 31) | 0;
        state = 1;
      }
    } else {
      if (token > 4) {
        acc = (acc - 13) | 0;
        state = 0;
      } else {
        acc = (acc ^ ((i * 3) | 0)) | 0;
        state = 2;
      }
    }
  }
  return (acc ^ state) >>> 0;
}
