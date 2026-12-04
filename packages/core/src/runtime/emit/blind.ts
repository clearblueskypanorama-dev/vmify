import type { StringBlindingMode } from '../../pack/blind.js';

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
    '    const b = []; let v = 0, nb = 0;',
    '    for (let i = 0; i < s.length; i++) {',
    '      const c = s.charCodeAt(i);',
    '      if (c === 61) break;',
    '      const d = c >= 65 && c <= 90 ? c - 65 : c >= 97 && c <= 122 ? c - 71 : c >= 48 && c <= 57 ? c + 4 : c === 43 ? 62 : 63;',
    '      v = ((v << 6) | d) & 0xffffff; nb += 6;',
    '      if (nb >= 8) { nb -= 8; b.push((v >> nb) & 255); }',
    '    }',
  ];
  if (perCall) {
    lines.push('    return { z: 1, m: ms >>> 0, b: Uint8Array.from(b) };');
    lines.push('  };');
    return lines;
  }
  lines.push(
    '    let st = (ms >>> 0) || 0x6d2b79f5;',
    '    for (let i = 0; i < b.length; i++) {',
    '      st ^= st << 13; st ^= st >>> 17; st ^= st << 5; st >>>= 0;',
    '      b[i] ^= st & 255;',
    '    }',
  );
  if (mode === 'utf16') {
    lines.push(
      '    let o = "";',
      '    for (let i = 0; i + 1 < b.length; i += 2) o += String.fromCharCode(b[i] | (b[i + 1] << 8));',
      '    return o;',
    );
  } else {
    lines.push(
      '    let o = "", i = 0;',
      '    while (i < b.length) {',
      '      const f = b[i++];',
      '      if (f < 128) o += String.fromCharCode(f);',
      '      else if ((f & 224) === 192) o += String.fromCharCode(((f & 31) << 6) | (b[i++] & 63));',
      '      else o += String.fromCharCode(((f & 15) << 12) | ((b[i++] & 63) << 6) | (b[i++] & 63));',
      '    }',
      '    return o;',
    );
  }
  lines.push('  };');
  return lines;
}
