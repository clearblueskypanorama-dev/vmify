/**
 * Rolling XOR with an xorshift32 keystream. This is a static-analysis cost, not
 * cryptography: the key travels with the payload inside the emitted bundle.
 */
export function xorStream(bytes: Uint8Array, key: number): Uint8Array {
  const out = new Uint8Array(bytes.length);
  // xorshift32 has 0 as an absorbing fixed point; map 0 to a non-zero state.
  let state = (key >>> 0) || 0x6d2b79f5;
  for (let i = 0; i < bytes.length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    out[i] = bytes[i]! ^ (state & 0xff);
  }
  return out;
}
