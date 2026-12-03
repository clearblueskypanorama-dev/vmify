/**
 * Byte-level primitives for the sync packer. Strings are stored as UTF-16 code
 * units so lone surrogates survive round-trips exactly; ASCII still costs one
 * byte per unit because the values are below 0x80.
 */
export class ByteWriter {
  private readonly out: number[] = [];

  get length(): number {
    return this.out.length;
  }

  u8(value: number): void {
    this.out.push(value & 0xff);
  }

  varint(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
      throw new RangeError(`varint value out of range: ${String(value)}`);
    }
    let remaining = value >>> 0;
    while (remaining >= 0x80) {
      this.out.push((remaining & 0x7f) | 0x80);
      remaining >>>= 7;
    }
    this.out.push(remaining);
  }

  u32(value: number): void {
    const word = value >>> 0;
    this.out.push(word & 0xff, (word >>> 8) & 0xff, (word >>> 16) & 0xff, word >>> 24);
  }

  float64(value: number): void {
    const buffer = new ArrayBuffer(8);
    new DataView(buffer).setFloat64(0, value, true);
    for (const byte of new Uint8Array(buffer)) this.out.push(byte);
  }

  utf16(text: string): void {
    this.varint(text.length);
    for (let i = 0; i < text.length; i++) this.varint(text.charCodeAt(i));
  }

  finish(): Uint8Array {
    return Uint8Array.from(this.out);
  }
}

export class ByteReader {
  private offset = 0;

  constructor(private readonly bytes: Uint8Array) {}

  get remaining(): number {
    return this.bytes.length - this.offset;
  }

  u8(): number {
    if (this.offset >= this.bytes.length) throw new RangeError('packed payload is truncated');
    return this.bytes[this.offset++]!;
  }

  u32(): number {
    if (this.offset + 4 > this.bytes.length) throw new RangeError('packed payload is truncated');
    const value =
      this.bytes[this.offset]! |
      (this.bytes[this.offset + 1]! << 8) |
      (this.bytes[this.offset + 2]! << 16) |
      (this.bytes[this.offset + 3]! << 24);
    this.offset += 4;
    return value >>> 0;
  }

  varint(): number {
    let result = 0;
    let shift = 0;
    for (;;) {
      const byte = this.u8();
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result >>> 0;
      shift += 7;
      if (shift > 28) throw new RangeError('packed varint is too long');
    }
  }

  float64(): number {
    if (this.offset + 8 > this.bytes.length) {
      throw new RangeError('packed payload is truncated');
    }
    const view = new DataView(this.bytes.buffer, this.bytes.byteOffset + this.offset, 8);
    this.offset += 8;
    return view.getFloat64(0, true);
  }

  utf16(): string {
    const length = this.varint();
    if (length > this.remaining) throw new RangeError('packed string is truncated');
    let text = '';
    for (let i = 0; i < length; i++) text += String.fromCharCode(this.varint());
    return text;
  }
}
