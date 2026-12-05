import { deriveSubSeed } from '../mutation/seed.js';
import type { VmProgram } from '../runtime/types.js';
import { xorStream } from './cipher.js';

/**
 * String/key blinding table (`docs/IR.md` §4.16, `D27`).
 *
 * Strings are interned by value so every node uses the same mask for the same
 * text. `utf16` keeps lone surrogates exact; `wtf8` (CESU-8 over UTF-16 code
 * units) trades two bytes per BMP unit for a compact byte stream.
 */
export type StringBlindingMode = 'utf16' | 'wtf8';

export interface BlindedStringEntry {
  readonly stringId: number;
  readonly maskSeed: number;
}

export function buildBlindedStringTable(
  program: VmProgram,
  seed: number,
): ReadonlyMap<string, BlindedStringEntry> {
  const table = new Map<string, BlindedStringEntry>();
  const add = (value: unknown): void => {
    if (typeof value !== 'string' || table.has(value)) return;
    const stringId = table.size;
    table.set(value, {
      stringId,
      maskSeed: deriveSubSeed(seed, `str:${String(stringId)}`),
    });
  };
  for (const fn of program.functions) {
    if (fn.nodes !== undefined && fn.nodes.length > 0) {
      for (const node of fn.nodes) for (const constant of node.consts) add(constant);
    } else {
      for (const constant of fn.consts) add(constant);
    }
  }
  return table;
}

export function maskedStringBytes(
  value: string,
  maskSeed: number,
  mode: StringBlindingMode,
): Uint8Array {
  return xorStream(encodeStringBytes(value, mode), maskSeed);
}

/**
 * UTF-16 code-unit palette (`V2-8a`). Blinded constants are stored as indices
 * into one string literal, so the security core restores text with `A[idx]`
 * instead of calling `String.fromCharCode`.
 */
export interface StringPalette {
  readonly chars: string;
  encode(value: string): Uint8Array;
}

export function createStringPalette(values: Iterable<string>): StringPalette {
  const units = new Set<number>();
  for (const value of values) {
    for (let index = 0; index < value.length; index++) units.add(value.charCodeAt(index));
  }
  const sorted = [...units].sort((left, right) => left - right);
  const lookup = new Map<number, number>();
  let chars = '';
  for (let index = 0; index < sorted.length; index++) {
    const unit = sorted[index]!;
    lookup.set(unit, index);
    chars += String.fromCharCode(unit);
  }
  return {
    chars,
    encode(value: string): Uint8Array {
      const bytes = new Uint8Array(value.length * 2);
      for (let position = 0; position < value.length; position++) {
        const index = lookup.get(value.charCodeAt(position))!;
        bytes[position * 2] = index & 0xff;
        bytes[position * 2 + 1] = index >>> 8;
      }
      return bytes;
    },
  };
}

export function maskedPaletteStringBytes(
  value: string,
  maskSeed: number,
  palette: StringPalette,
): Uint8Array {
  return xorStream(palette.encode(value), maskSeed);
}

/** Masks little-endian palette indices back into a string (`V2-8c`). */
export function decodePaletteStringBytes(bytes: Uint8Array, palette: string): string {
  let text = '';
  for (let index = 0; index + 1 < bytes.length; index += 2) {
    const unit = bytes[index]! | (bytes[index + 1]! << 8);
    if (unit >= palette.length) {
      throw new RangeError('packed palette index is out of range');
    }
    text += palette[unit];
  }
  return text;
}

export function encodeStringBytes(value: string, mode: StringBlindingMode): Uint8Array {
  if (mode === 'utf16') {
    const bytes = new Uint8Array(value.length * 2);
    for (let i = 0; i < value.length; i++) {
      const unit = value.charCodeAt(i);
      bytes[i * 2] = unit & 0xff;
      bytes[i * 2 + 1] = unit >>> 8;
    }
    return bytes;
  }
  const bytes: number[] = [];
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit < 0x80) {
      bytes.push(unit);
    } else if (unit < 0x800) {
      bytes.push(0xc0 | (unit >>> 6), 0x80 | (unit & 0x3f));
    } else {
      bytes.push(0xe0 | (unit >>> 12), 0x80 | ((unit >>> 6) & 0x3f), 0x80 | (unit & 0x3f));
    }
  }
  return Uint8Array.from(bytes);
}

export function decodeStringBytes(bytes: Uint8Array, mode: StringBlindingMode): string {
  if (mode === 'utf16') {
    let text = '';
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      text += String.fromCharCode(bytes[i]! | (bytes[i + 1]! << 8));
    }
    return text;
  }
  let text = '';
  let index = 0;
  while (index < bytes.length) {
    const first = bytes[index++]!;
    if (first < 0x80) {
      text += String.fromCharCode(first);
    } else if ((first & 0xe0) === 0xc0) {
      const second = bytes[index++]!;
      text += String.fromCharCode(((first & 0x1f) << 6) | (second & 0x3f));
    } else {
      const second = bytes[index++]!;
      const third = bytes[index++]!;
      text += String.fromCharCode(
        ((first & 0x0f) << 12) | ((second & 0x3f) << 6) | (third & 0x3f),
      );
    }
  }
  return text;
}
