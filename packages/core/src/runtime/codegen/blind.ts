import type { StringBlindingMode } from '../../pack/blind.js';
import {
  emitBase64DecodeLines,
  emitStringDecodeLines,
  emitXorKeystreamLines,
} from '../../codec/runtime-helpers.js';

/**
 * Emits the literal-bundle `_bs` decoder (`M3.1`). Packed bundles decode the
 * same masks inside `_u`, so this helper is only present for `literal` output.
 * The mask is the shared xorshift32 stream; decoding happens once at startup,
 * before `_P` is built.
 */
export function emitStringBlindSupport(
  mode: StringBlindingMode,
  perCall = false,
): string[] {
  const lines = [
    '  const _bs = (s, ms) => {',
    ...emitBase64DecodeLines('    ', 's', 'b'),
  ];
  if (perCall) {
    lines.push('    return { z: 1, m: ms >>> 0, b: Uint8Array.from(b) };');
    lines.push('  };');
    return lines;
  }
  lines.push(
    ...emitXorKeystreamLines('    ', 'b', 'ms', '0x6d2b79f5'),
  );
  lines.push(...emitStringDecodeLines('    ', 'b', mode, 'o', 'i'));
  lines.push('  };');
  return lines;
}
