import { decodeStringBytes, maskedStringBytes, type StringBlindingMode } from '../pack/blind.js';
import { xorStream } from '../pack/cipher.js';

/**
 * Per-call string decoding (`M4.4`, `ADR-0008` `D34`/`D35`).
 *
 * Blinded constants stay as masked byte records in the program. Emitted
 * runtimes decode them into a frame-local LUT on first access.
 */

/** A string constant that has not been decoded yet. */
export interface BlindedConstant {
  readonly __vmifyBlind: 1;
  /** Bytes still masked with the static per-string seed. */
  readonly bytes: Uint8Array;
  readonly maskSeed: number;
  readonly mode: StringBlindingMode;
}

export function isBlindedConstant(value: unknown): value is BlindedConstant {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { readonly __vmifyBlind?: unknown }).__vmifyBlind === 1
  );
}

export function blindConstant(
  value: string,
  maskSeed: number,
  mode: StringBlindingMode,
): BlindedConstant {
  return {
    __vmifyBlind: 1,
    bytes: maskedStringBytes(value, maskSeed, mode),
    maskSeed,
    mode,
  };
}

export function revealConstant(record: BlindedConstant): string {
  return decodeStringBytes(xorStream(record.bytes, record.maskSeed), record.mode);
}
