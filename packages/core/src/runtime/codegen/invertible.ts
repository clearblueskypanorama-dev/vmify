import type { ChaosEmitContext } from '../chaos/registry.js';
import { fnv1aMixExpr } from '../../codec/runtime-helpers.js';
import {
  asDagPlan,
  type BinaryAtom,
  type UnaryAtom,
} from '../chaos/invertible.js';

/**
 * Emits the engine 4 `_ch` arm from the build-time `DagPlan`.
 *
 * Consecutive unary atoms are fused into one nested JS expression per lane, so
 * the plan changes the emitted AST instead of shipping a table. Only the
 * forward direction is emitted; the inverse stays in `runVm`/tests for the
 * `M3.2c` hijacked-op restore path.
 */

function fuseUnary(expression: string, atom: UnaryAtom): string {
  switch (atom.kind) {
    case 'affine':
      return `((Math.imul(${expression}, ${String(atom.odd)}) + ${String(atom.add)}) | 0)`;
    case 'rot':
      return `((${expression} << ${String(atom.r)}) | (${expression} >>> ${String(32 - atom.r)}))`;
    case 'tfunc':
      return `((${expression} + (Math.imul(${expression}, ${expression}) | ${String(atom.c)})) | 0)`;
    default:
      return `(${expression} ^ ${String(atom.k)})`;
  }
}

function fuseAtoms(lane: string, atoms: readonly UnaryAtom[]): string {
  let expression = lane;
  for (const atom of atoms) expression = fuseUnary(expression, atom);
  return expression;
}

function binaryLines(atom: BinaryAtom): string[] {
  switch (atom.kind) {
    case 'shear':
      return ['      a = (a + b) | 0;'];
    case 'feistel': {
      const r = String(atom.r);
      const l = String(32 - atom.r);
      return [
        '      a = (a + b) | 0;',
        `      b = (b ^ ((a << ${r}) | (a >>> ${l}))) | 0;`,
      ];
    }
    case 'quandle': {
      const r = String(atom.r);
      const l = String(32 - atom.r);
      return [`      a = (a ^ ((b << ${r}) | (b >>> ${l}))) | 0;`];
    }
    default:
      return ['      a = a ^ b; b = a ^ b; a = a ^ b;'];
  }
}

export function emitInvertibleDagArm(ctx: ChaosEmitContext): readonly string[] {
  const plan = asDagPlan(ctx.plan);
  const lines: string[] = [
    '      const n = pg.length < 2 ? 0 : (pg[0] | (pg[1] << 8));',
    '      const a0 = pg.length < 10 ? 0 : ((pg[2] | (pg[3] << 8) | (pg[4] << 16) | (pg[5] << 24)) | 0);',
    '      const b0 = pg.length < 10 ? 0 : ((pg[6] | (pg[7] << 8) | (pg[8] << 16) | (pg[9] << 24)) | 0);',
    '      let a = a0, b = b0;',
  ];
  for (const group of plan.groups) {
    if (group.binary !== undefined) lines.push(...binaryLines(group.binary));
    if (group.a.length > 0) lines.push(`      a = (${fuseAtoms('a', group.a)}) | 0;`);
    if (group.b.length > 0) lines.push(`      b = (${fuseAtoms('b', group.b)}) | 0;`);
  }
  lines.push(
    '      const m32 = (a ^ ((b << 13) | (b >>> 19))) >>> 0;',
    '      let h = 2166136261, pc = 10;',
    `      h = ${fnv1aMixExpr('h', 'a0')};`,
    `      h = ${fnv1aMixExpr('h', 'b0')};`,
    '      for (let t = 0; t < n && pc < pg.length; t++) {',
    '        const tag = pg[pc++]; let i = 0, j = 0;',
    '        if (tag < 4) i = pg[pc++] | 0;',
    '        if (tag === 2) j = pg[pc++] | 0;',
    `        h = ${fnv1aMixExpr('h', '((tag << 24) | (i << 16) | (j << 8) | (t & 255))')};`,
    '        if (tag === 0) { if (i + 1 < o.length) { const v = o[i]; o[i] = o[i + 1]; o[i + 1] = v; } }',
    '        else if (tag === 1) { if (i + 2 < o.length) { const v = o[i]; o[i] = o[i + 2]; o[i + 2] = v; } }',
    '        else if (tag === 2) { if (i < o.length && j < o.length) { const v = o[i]; o[i] = o[j]; o[j] = v; } }',
    '      }',
    '      if (pc + 6 <= pg.length) {',
    '        const hc = pg[pc] | (pg[pc + 1] << 8);',
    '        const em = (pg[pc + 2] | (pg[pc + 3] << 8) | (pg[pc + 4] << 16) | (pg[pc + 5] << 24)) >>> 0;',
    '        pc += 6;',
    '        for (let k = 0; k < hc && pc < pg.length; k++) {',
    '          const ot = pg[pc++];',
    '          let d, ai, bi;',
    '          if (ot < 3) {',
    '            if (pc + 6 > pg.length) break;',
    '            d = pg[pc] | (pg[pc + 1] << 8); pc += 2;',
    '            ai = pg[pc] | (pg[pc + 1] << 8); pc += 2;',
    '            bi = pg[pc] | (pg[pc + 1] << 8); pc += 2;',
    '            if (d >= o.length) continue;',
    '            const l = o[ai], r = o[bi];',
    '            let v;',
    '            if (ot === 0) v = (l + r) | 0;',
    '            else if (ot === 1) v = (l - r) | 0;',
    '            else v = l ^ r;',
    '            o[d] = (v ^ m32 ^ em) | 0;',
    '          } else if (ot === 3) {',
    '            if (pc + 12 > pg.length) break;',
    '            d = pg[pc] | (pg[pc + 1] << 8); pc += 2;',
    '            ai = pg[pc] | (pg[pc + 1] << 8); pc += 2;',
    '            const oa = (pg[pc] | (pg[pc + 1] << 8) | (pg[pc + 2] << 16) | (pg[pc + 3] << 24)) | 0; pc += 4;',
    '            const ob = (pg[pc] | (pg[pc + 1] << 8) | (pg[pc + 2] << 16) | (pg[pc + 3] << 24)) | 0; pc += 4;',
    '            if (d >= o.length) continue;',
    '            o[d] = (Math.imul(o[ai], oa) + ob ^ m32 ^ em) | 0;',
    '          } else if (ot === 4) {',
    '            if (pc + 8 > pg.length) break;',
    '            d = pg[pc] | (pg[pc + 1] << 8); pc += 2;',
    '            ai = pg[pc] | (pg[pc + 1] << 8); pc += 2;',
    '            const ok = (pg[pc] | (pg[pc + 1] << 8) | (pg[pc + 2] << 16) | (pg[pc + 3] << 24)) | 0; pc += 4;',
    '            if (d >= o.length) continue;',
    '            o[d] = (o[ai] ^ ok ^ m32 ^ em) | 0;',
    '          } else {',
    '            break;',
    '          }',
    '        }',
    '      }',
    '      return { s: o, o: (h ^ m32 ^ s0) >>> 0 };',
  );
  return lines;
}
