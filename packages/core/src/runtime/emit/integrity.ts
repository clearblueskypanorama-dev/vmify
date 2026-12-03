import type { RuntimeFeatures } from '../features.js';

/**
 * Emits the `INV-C1` verifier (`_vf`) for mesh programs. The digest formula
 * mirrors `runtime/integrity.ts`; keep both in step when the chain changes.
 *
 * `hasChaos` gates the edge-table fold so a program without chaos ships the
 * smaller node-only verifier.
 */
export function emitIntegritySupport(features: RuntimeFeatures): string[] {
  if (!features.hasIntegrity) return [];

  const lines: string[] = [
    '  const _V = new Uint8Array(_P.length);',
    '  const _vf = (id) => {',
    '    const n = _P[id].n; let h = 2166136261;',
  ];
  if (features.hasChaos) {
    lines.push('    const x = _P[id].x;');
    lines.push('    if (x !== void 0) {');
    lines.push('      h = Math.imul((h ^ x.length) >>> 0, 16777619) >>> 0;');
    lines.push('      for (let e = 0; e < x.length; e++) {');
    lines.push('        const ed = x[e];');
    lines.push('        h = Math.imul((h ^ ed.length) >>> 0, 16777619) >>> 0;');
    lines.push('        for (let j = 0; j < ed.length; j++) {');
    lines.push('          const hp = ed[j];');
    lines.push('          h = Math.imul((h ^ hp[0]) >>> 0, 16777619) >>> 0;');
    lines.push('          h = Math.imul((h ^ hp[1]) >>> 0, 16777619) >>> 0;');
    lines.push('          h = Math.imul((h ^ hp[2].length) >>> 0, 16777619) >>> 0;');
    lines.push(
      '          for (let b = 0; b < hp[2].length; b++) h = Math.imul((h ^ hp[2][b]) >>> 0, 16777619) >>> 0;',
    );
    lines.push('        }');
    lines.push('      }');
    lines.push('    }');
  }
  lines.push('    for (let k = 0; k < n.length; k++) {');
  lines.push('      const nd = n[k];');
  lines.push('      h = Math.imul((h ^ (nd.e | 0)) >>> 0, 16777619) >>> 0;');
  lines.push('      h = Math.imul((h ^ nd.c.length) >>> 0, 16777619) >>> 0;');
  lines.push(
    '      for (let i = 0; i < nd.c.length; i++) h = Math.imul((h ^ nd.c[i]) >>> 0, 16777619) >>> 0;',
  );
  lines.push('      const y = nd.y;');
  lines.push(
    '      h = Math.imul((h ^ (y === void 0 ? 0 : y.length)) >>> 0, 16777619) >>> 0;',
  );
  lines.push(
    '      if (y !== void 0) for (let i = 0; i < y.length; i++) h = Math.imul((h ^ y[i]) >>> 0, 16777619) >>> 0;',
  );
  lines.push(
    '      if (nd.d !== void 0 && nd.d !== h) throw new RangeError("vmify: mesh node integrity check failed");',
  );
  lines.push('    }');
  lines.push('    _V[id] = 1;');
  lines.push('  };');
  return lines;
}
