/**
 * Tiny LZSS used only above the 1 KiB threshold. Each flag byte covers eight
 * tokens: bit set means literal, bit clear means a 12-bit back-distance plus a
 * 4-bit length (3..18). The decoder in the emitted runtime mirrors this file.
 */
const WINDOW = 4095;
const MIN_MATCH = 3;
const MAX_MATCH = 18;
const MAX_CHAIN = 48;

function keyAt(input: Uint8Array, position: number): number {
  return (input[position]! << 16) | (input[position + 1]! << 8) | input[position + 2]!;
}

export function lzssCompress(input: Uint8Array): Uint8Array {
  const out: number[] = [];
  const head = new Map<number, number>();
  const previous = new Int32Array(input.length).fill(-1);

  const insert = (position: number): void => {
    if (position + 2 >= input.length) return;
    const key = keyAt(input, position);
    previous[position] = head.get(key) ?? -1;
    head.set(key, position);
  };

  let position = 0;
  while (position < input.length) {
    const flagAt = out.length;
    out.push(0);
    let flags = 0;

    for (let bit = 0; bit < 8 && position < input.length; bit++) {
      let bestLength = 0;
      let bestDistance = 0;

      if (position + MIN_MATCH <= input.length) {
        let candidate = head.get(keyAt(input, position));
        let chain = 0;
        while (
          candidate !== undefined &&
          candidate >= 0 &&
          position - candidate <= WINDOW &&
          chain < MAX_CHAIN
        ) {
          let length = 0;
          while (
            length < MAX_MATCH &&
            position + length < input.length &&
            input[candidate + length] === input[position + length]
          ) {
            length++;
          }
          if (length > bestLength) {
            bestLength = length;
            bestDistance = position - candidate;
            if (length === MAX_MATCH) break;
          }
          candidate = previous[candidate];
          chain++;
        }
      }

      if (bestLength >= MIN_MATCH) {
        out.push(bestDistance & 0xff, ((bestDistance >> 8) << 4) | (bestLength - MIN_MATCH));
        for (let offset = 0; offset < bestLength; offset++) insert(position + offset);
        position += bestLength;
      } else {
        // A set flag bit is a literal token; a clear bit starts a 2-byte match.
        flags |= 1 << bit;
        out.push(input[position]!);
        insert(position);
        position++;
      }
    }

    out[flagAt] = flags;
  }

  return Uint8Array.from(out);
}

export function lzssDecompress(input: Uint8Array): Uint8Array {
  const out: number[] = [];
  let position = 0;

  while (position < input.length) {
    const flags = input[position++]!;
    for (let bit = 0; bit < 8 && position < input.length; bit++) {
      if ((flags & (1 << bit)) !== 0) {
        out.push(input[position++]!);
        continue;
      }
      if (position + 1 >= input.length) throw new RangeError('lzss payload is truncated');
      const low = input[position++]!;
      const high = input[position++]!;
      const distance = low | ((high >> 4) << 8);
      const length = (high & 0x0f) + MIN_MATCH;
      if (distance === 0 || distance > out.length) {
        throw new RangeError(`lzss back-distance ${String(distance)} is invalid`);
      }
      for (let offset = 0; offset < length; offset++) {
        out.push(out[out.length - distance]!);
      }
    }
  }

  return Uint8Array.from(out);
}
