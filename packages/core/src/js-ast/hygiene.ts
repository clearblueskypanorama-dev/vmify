import { createSeededPrng } from '../mutation/prng.js';
import type { SymId } from './nodes.js';

/**
 * Symbol arena (`V2-1`). Every emitted identifier is allocated here, so two
 * helpers can never collide and the same seed produces the same names.
 */

const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

export interface SymbolArena {
  fresh(hint?: string): SymId;
  /** Registers a fixed, source-level name (stub parameters and setters). */
  reserve(name: string): SymId;
  nameOf(sym: SymId): string;
}

function shuffleAlphabet(seed: number): string {
  const letters = [...LETTERS];
  const prng = createSeededPrng(seed);
  for (let index = letters.length - 1; index > 0; index--) {
    const swap = prng.nextInt(index + 1);
    const value = letters[index]!;
    letters[index] = letters[swap]!;
    letters[swap] = value;
  }
  return letters.join('');
}

function encode(index: number, alphabet: string): string {
  const base = alphabet.length;
  let value = index;
  let out = '';
  do {
    out = alphabet[value % base]! + out;
    value = Math.floor(value / base);
  } while (value > 0);
  return out;
}

export function createSymbolArena(seed = 0, prefix = '_'): SymbolArena {
  const alphabet = shuffleAlphabet(seed);
  const names: string[] = [];
  const used = new Set<string>();
  let next = 0;
  return {
    fresh(): SymId {
      let name: string;
      do {
        name = `${prefix}${encode(next++, alphabet)}`;
      } while (used.has(name));
      used.add(name);
      names.push(name);
      return (names.length - 1) as SymId;
    },
    reserve(name: string): SymId {
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) || used.has(name)) {
        throw new RangeError(`cannot reserve symbol ${name}`);
      }
      used.add(name);
      names.push(name);
      return (names.length - 1) as SymId;
    },
    nameOf(sym: SymId): string {
      const name = names[sym as number];
      if (name === undefined) throw new RangeError(`unknown symbol ${String(sym)}`);
      return name;
    },
  };
}
