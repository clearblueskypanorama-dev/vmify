import type { RuntimeFeatures } from '../features.js';
import type { TamperPolicy } from '../types.js';
import { emitChaosEdgeFoldLines } from '../../codec/runtime-helpers.js';

/**
 * Emits the `INV-C1` verifier (`_vf`) for mesh programs. The digest formula
 * mirrors `runtime/integrity.ts`; keep both in step when the chain changes.
 *
 * `hasChaos` gates the edge-table fold so a program without chaos ships the
 * smaller node-only verifier. `tamper` selects the mismatch branch: `passive`
 * throws, `degrade` ignores the mismatch, and `trap` runs `debugger` first.
 */
export function emitIntegritySupport(
  features: RuntimeFeatures,
  tamper: TamperPolicy = 'passive',
  fnv = '_mx',
): string[] {
  if (!features.hasIntegrity) return [];

  const lines: string[] = [
    '  const _V = new Uint8Array(_P.length);',
    '  const _vf = (id) => {',
    '    const n = _P[id].n; let h = 2166136261;',
  ];
  if (features.hasChaos) {
    lines.push(...emitChaosEdgeFoldLines('    ', 'h', '_P[id].x', fnv));
  }
  lines.push('    for (let k = 0; k < n.length; k++) {');
  lines.push('      const nd = n[k];');
  lines.push(`      h = ${fnv}(h, nd.e | 0);`);
  lines.push(`      h = ${fnv}(h, nd.c.length);`);
  lines.push(`      for (let i = 0; i < nd.c.length; i++) h = ${fnv}(h, nd.c[i]);`);
  lines.push('      const y = nd.y;');
  lines.push(`      h = ${fnv}(h, y === void 0 ? 0 : y.length);`);
  lines.push(
    `      if (y !== void 0) for (let i = 0; i < y.length; i++) h = ${fnv}(h, y[i]);`,
  );
  if (tamper === 'degrade') {
    // Mismatch is ignored by policy; keep computing so the runtime shape stays
    // identical to the other tiers.
    lines.push('      if (nd.d !== void 0 && nd.d !== h) { /* degrade: continue */ }');
  } else if (tamper === 'trap') {
    lines.push(
      '      if (nd.d !== void 0 && nd.d !== h) { debugger; throw new RangeError("vmify: mesh node integrity check failed"); }',
    );
  } else {
    lines.push(
      '      if (nd.d !== void 0 && nd.d !== h) throw new RangeError("vmify: mesh node integrity check failed");',
    );
  }
  lines.push('    }');
  lines.push('    _V[id] = 1;');
  lines.push('  };');
  return lines;
}
