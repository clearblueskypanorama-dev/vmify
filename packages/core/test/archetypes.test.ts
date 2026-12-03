import { describe, expect, it } from 'vitest';
import type { IrOp, IrTerminator } from '../src/ir/types.js';
import { OPS } from '../src/isa/spec.js';
import {
  ARCHETYPES,
  IR_ONLY_ARCHETYPE,
  OP_ARCHETYPE,
  TERMINATOR_ARCHETYPE,
  type Archetype,
} from '../src/mesh/archetypes.js';

type Opkey = IrOp['op'];
type TerminatorKey = IrTerminator['op'];

const OP_KEYS = Object.keys(OPS) as Opkey[];
const IR_ONLY_KEYS = Object.keys(IR_ONLY_ARCHETYPE) as Opkey[];
const TERMINATOR_KEYS = Object.keys(TERMINATOR_ARCHETYPE) as TerminatorKey[];

function countByArchetype(map: Readonly<Record<string, Archetype>>): Record<Archetype, number> {
  const counts = { compute: 0, data: 0, control: 0, async: 0 };
  for (const archetype of Object.values(map)) counts[archetype]++;
  return counts;
}

describe('archetype partition (M2.2 / IR.md §4.8)', () => {
  it('assigns every OPS key on exactly one axis', () => {
    // `OPS` contains the 6 terminator opcodes too; they belong to the
    // IrTerminator axis. Everything else must have a non-terminator entry.
    const terminatorSet = new Set<string>(TERMINATOR_KEYS);
    for (const name of OP_KEYS) {
      const onOpAxis = Object.prototype.hasOwnProperty.call(OP_ARCHETYPE, name);
      const onTerminatorAxis = terminatorSet.has(name);
      expect(onOpAxis !== onTerminatorAxis, `${name} must be on exactly one axis`).toBe(true);
    }
  });

  it('covers all IrOp-only variants', () => {
    expect(IR_ONLY_KEYS.sort()).toEqual(['GET_KEYS', 'INSTANCEOF', 'NEW_TARGET', 'VOID']);
    for (const name of IR_ONLY_KEYS) {
      expect(OP_ARCHETYPE[name], `${name} must not also be a real opcode`).toBeUndefined();
      expect(IR_ONLY_ARCHETYPE[name]).toBeDefined();
    }
  });

  it('covers every IrTerminator variant', () => {
    expect(TERMINATOR_KEYS.sort()).toEqual([
      'AWAIT',
      'END_FINALLY',
      'JMP',
      'JMP_IF_FALSE',
      'MESH_JUMP',
      'RET',
      'THROW',
    ]);
    for (const name of TERMINATOR_KEYS) {
      expect(OP_ARCHETYPE[name], `${name} must live on the terminator axis`).toBeUndefined();
    }
  });

  it('keeps the documented 93-way disjoint split', () => {
    const opCounts = countByArchetype(OP_ARCHETYPE);
    expect(opCounts).toEqual({ compute: 44, data: 11, control: 27, async: 0 });

    const irOnlyCounts = countByArchetype(IR_ONLY_ARCHETYPE);
    expect(irOnlyCounts).toEqual({ compute: 1, data: 2, control: 1, async: 0 });

    const terminatorCounts = countByArchetype(TERMINATOR_ARCHETYPE);
    expect(terminatorCounts).toEqual({ compute: 2, data: 0, control: 4, async: 1 });

    const total =
      Object.keys(OP_ARCHETYPE).length +
      Object.keys(IR_ONLY_ARCHETYPE).length +
      Object.keys(TERMINATOR_ARCHETYPE).length;
    expect(total).toBe(93);
  });

  it('only uses declared archetypes', () => {
    const declared = new Set<string>(ARCHETYPES);
    for (const map of [OP_ARCHETYPE, IR_ONLY_ARCHETYPE, TERMINATOR_ARCHETYPE]) {
      for (const value of Object.values(map)) expect(declared.has(value)).toBe(true);
    }
  });
});
