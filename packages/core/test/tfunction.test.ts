import { describe, expect, it } from 'vitest';
import {
  invertTFunction,
  tFunction,
  T_FUNCTION_CONSTANTS,
} from '../src/isa/tfunction.js';

const BOUNDARY = [
  0,
  1,
  -1,
  0x7fffffff,
  -0x80000000,
  0x55555555,
  0xffffffff,
  0x12345678,
  -0x12345678,
];

describe('2-adic T-function (M3.2b)', () => {
  for (const c of T_FUNCTION_CONSTANTS) {
    it(`is a 16-bit permutation (C=${String(c)})`, () => {
      const seen = new Set<number>();
      for (let x = 0; x < 65536; x++) seen.add(tFunction(x, c) & 0xffff);
      expect(seen.size).toBe(65536);
    });

    it(`round-trips boundaries and random vectors (C=${String(c)})`, () => {
      for (const x of BOUNDARY) {
        expect(invertTFunction(tFunction(x, c), c)).toBe(x | 0);
      }
      let state = 0x9e3779b1;
      for (let index = 0; index < 10_000; index++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        const x = state | 0;
        expect(invertTFunction(tFunction(x, c), c)).toBe(x);
        const y = Math.imul(state ^ 0x1234, 0x01000193) | 0;
        expect(tFunction(invertTFunction(y, c), c)).toBe(y);
      }
    });
  }

  it('keeps lower output bits independent of higher input bits', () => {
    for (const c of T_FUNCTION_CONSTANTS) {
      for (const bit of [0, 7, 15, 23, 31]) {
        const base = 0x0f0f0f0f | 0;
        const flipped = (base ^ (1 << bit)) | 0;
        const lower = 2 ** bit - 1;
        expect((tFunction(base, c) ^ tFunction(flipped, c)) & lower).toBe(0);
      }
    }
  });
});
