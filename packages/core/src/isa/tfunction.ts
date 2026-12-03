/**
 * 2-adic T-function and its exact triangular inverse (`D29`).
 *
 * `t(x) = x + (x * x | C) mod 2^32` is a permutation for `C ≡ 5, 7 (mod 8)`
 * (Klimov-Shamir). Output bit `i` depends only on input bits `0..i`, so the
 * inverse recovers one input bit per step from least to most significant.
 * This is exact for the whole 2^32 domain; no Newton iteration is used.
 */

export const T_FUNCTION_CONSTANTS = [5, 7, 13, 15] as const;

export type TFunctionConstant = (typeof T_FUNCTION_CONSTANTS)[number];

export function tFunction(x: number, c: number): number {
  return (x + (Math.imul(x, x) | c)) | 0;
}

export function invertTFunction(y: number, c: number): number {
  let x = 0;
  for (let bit = 0; bit < 32; bit++) {
    if (((tFunction(x, c) >>> bit) & 1) !== ((y >>> bit) & 1)) {
      x = (x | (1 << bit)) | 0;
    }
  }
  return x | 0;
}
