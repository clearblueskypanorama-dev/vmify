import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { countSlotReads } from '../src/backends/superops.js';
import {
  IR_OPS,
  IR_OP_META_NAMES,
  readSlotsOf,
  readTerminatorSlots,
  writeSlotsOf,
} from '../src/ir/spec.js';
import { lowerProgram } from '../src/ir/lower.js';
import { opArchetype } from '../src/mesh/archetypes.js';

/**
 * `V2-1` conformance: the IR spec table is total, matches legacy read-slot
 * accounting, and records the reserved IR-only ops honestly.
 */

const FIXTURE = `
  function mix(a, b) {
    const label = "mix";
    const obj = { a, b };
    const arr = [a, b, 3];
    let total = (a + b) | 0;
    total = total ^ (a << 1);
    for (let i = 0; i < 2; i++) total = (total + arr[i]) | 0;
    return total + obj.a + label.length;
  }
  function glob(x) {
    return sharedValue + typeof missingValue + x;
  }
  function closureFactory(seed) {
    let value = seed;
    return function inner(step) {
      value = (value + step) | 0;
      return value;
    };
  }
  class Box {
    constructor(v) {
      this.v = v;
    }
    read() {
      return this.v;
    }
  }
  async function delayed(v) {
    try {
      return await Promise.resolve(v);
    } finally {
      globalThis.__v2_oracle_finally = v;
    }
  }
  out = mix(1, 2) + glob(3) + new Box(4).read() + closureFactory(1)(2);
`;

function lowerFixture() {
  const parsed = parseSync('ir-spec.mjs', FIXTURE, {
    sourceType: 'module',
    preserveParens: false,
  });
  if (parsed.errors.length > 0) {
    throw new Error(`fixture does not parse: ${parsed.errors[0]?.message}`);
  }
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

describe('ir/spec (V2-1)', () => {
  it('has metadata for every IR op', () => {
    expect(Object.keys(IR_OPS).sort()).toEqual([...IR_OP_META_NAMES].sort());
    for (const name of IR_OP_META_NAMES) {
      const spec = IR_OPS[name];
      expect(spec.archetype).toBe(opArchetype(name));
    }
  });

  it('matches legacy read-slot accounting on a real module', () => {
    const module = lowerFixture();
    for (const fn of module.functions) {
      const expected = countSlotReads(fn);
      const actual = new Map<number, number>();
      const add = (slot: number): void => {
        actual.set(slot, (actual.get(slot) ?? 0) + 1);
      };
      for (const block of fn.blocks) {
        for (const op of block.ops) {
          for (const slot of readSlotsOf(op)) add(slot);
        }
        for (const slot of readTerminatorSlots(block.terminator)) add(slot);
      }
      expect(actual).toEqual(expected);
    }
  });

  it('reports in-place write slots for POST_INC', () => {
    const op = { op: 'POST_INC', dst: 1, target: 0 } as const;
    expect(readSlotsOf(op)).toEqual([0]);
    expect(writeSlotsOf(op)).toEqual([1, 0]);
  });

  it('reports contiguous windows for call and closure operands', () => {
    const module = lowerFixture();
    let sawCall = false;
    let sawNew = false;
    let sawClosure = false;
    for (const fn of module.functions) {
      for (const block of fn.blocks) {
        for (const op of block.ops) {
          if (op.op === 'CALL') {
            sawCall = true;
            expect(IR_OPS.CALL.contiguousWindow(op)).toEqual({
              start: op.argStartSlot,
              count: op.argCount,
            });
          } else if (op.op === 'NEW') {
            sawNew = true;
            expect(IR_OPS.NEW.contiguousWindow(op)).toEqual({
              start: op.argStartSlot,
              count: op.argCount,
            });
          } else if (op.op === 'MAKE_CLOSURE') {
            sawClosure = true;
            expect(IR_OPS.MAKE_CLOSURE.contiguousWindow(op)).toEqual({
              start: op.cellStartSlot,
              count: op.cellCount,
            });
          }
        }
      }
    }
    expect(sawCall).toBe(true);
    expect(sawNew).toBe(true);
    expect(sawClosure).toBe(true);
  });

  it('marks the reserved IR-only ops and never lowers them', () => {
    expect(IR_OPS.INSTANCEOF.pure).toBe(false);
    expect(IR_OPS.GET_KEYS.pure).toBe(false);
    expect(IR_OPS.NEW_TARGET.pure).toBe(true);
    const module = lowerFixture();
    const seen = new Set<string>();
    for (const fn of module.functions) {
      for (const block of fn.blocks) {
        for (const op of block.ops) seen.add(op.op);
      }
    }
    expect(seen.has('INSTANCEOF')).toBe(false);
    expect(seen.has('GET_KEYS')).toBe(false);
    expect(seen.has('NEW_TARGET')).toBe(false);
  });

  it('keeps Int32 closure limited to integer arithmetic', () => {
    const closed = IR_OP_META_NAMES.filter((name) => IR_OPS[name].int32Closed);
    expect(new Set(closed)).toEqual(
      new Set([
        'MOV',
        'ADD_I32',
        'SUB_I32',
        'MUL_I32',
        'BIT_AND',
        'BIT_OR',
        'BIT_XOR',
        'SHL',
        'SHR',
        'USHR',
        'BIT_NOT',
      ]),
    );
  });
});
