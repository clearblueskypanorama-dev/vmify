import { deriveSubSeed } from '../mutation/seed.js';
import type { VmProgram } from '../runtime/types.js';
import { base64Decode, base64Encode } from './base64.js';
import type { StringBlindingMode, StringPalette } from './blind.js';
import { xorStream } from './cipher.js';
import { lzssCompress, lzssDecompress } from './lzss.js';
import { deserializeProgram, serializeProgram } from './serialize.js';

export interface PackedProgram {
  /** Base64 payload embedded in the emitted runtime. */
  readonly payload: string;
  /** xorshift32 seed; travels with the bundle (obfuscation, not crypto). */
  readonly key: number;
  readonly compressed: boolean;
  /** Byte length before the packer pipeline. */
  readonly serializedBytes: number;
  /** Byte length after LZSS/XOR, before base64. */
  readonly packedBytes: number;
}

export interface PackOptions {
  /** Normalized 32-bit seed; drives `deriveSubSeed(seed, 'pack')`. */
  seed?: number;
  /** LZSS is only attempted above this byte length. Default: 1024. */
  compressThreshold?: number;
  /** Mask string constants in the serialized program (`M3.1`). */
  stringBlinding?: StringBlindingMode;
  /** Palette index records for strings (`V2-8c` constRecord). */
  palette?: StringPalette;
  /** Omit node digests and `fn.eh` (`V2-8c` c-3 `degrade`). */
  omitDigest?: boolean;
}

export function packProgram(program: VmProgram, options: PackOptions = {}): PackedProgram {
  const serialized = serializeProgram(program, {
    seed: options.seed ?? 0,
    ...(options.stringBlinding === undefined
      ? {}
      : { stringBlinding: options.stringBlinding }),
    ...(options.palette === undefined ? {} : { palette: options.palette }),
    ...(options.omitDigest === true ? { omitDigest: true } : {}),
  });
  const threshold = options.compressThreshold ?? 1024;
  const candidate = serialized.length > threshold ? lzssCompress(serialized) : undefined;
  const compressed = candidate !== undefined && candidate.length < serialized.length;
  const body = compressed ? candidate! : serialized;
  const key = deriveSubSeed(options.seed ?? 0, 'pack');
  const encrypted = xorStream(body, key);
  return {
    payload: base64Encode(encrypted),
    key,
    compressed,
    serializedBytes: serialized.length,
    packedBytes: encrypted.length,
  };
}

export interface UnpackProgramOptions {
  /** Palette chars for `TAG_PALETTE_STRING` records (`V2-8c`). */
  readonly palette?: string;
}

/** Reference decoder for tests; the emitted runtime has its own JS copy. */
export function unpackProgram(
  packed: PackedProgram,
  options: UnpackProgramOptions = {},
): VmProgram {
  const bytes = xorStream(base64Decode(packed.payload), packed.key);
  return deserializeProgram(
    packed.compressed ? lzssDecompress(bytes) : bytes,
    options.palette === undefined ? {} : { palette: options.palette },
  );
}

export { base64Decode, base64Encode } from './base64.js';
export { xorStream } from './cipher.js';
export { lzssCompress, lzssDecompress } from './lzss.js';
export { deserializeProgram, serializeProgram } from './serialize.js';
