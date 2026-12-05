import { deriveSubSeed } from '../mutation/seed.js';
import {
  buildBlindedStringTable,
  createStringPalette,
  maskedPaletteStringBytes,
  type StringPalette,
} from '../pack/blind.js';
import { computeNodeKeys, digestMix } from './integrity.js';
import type { VmNodeCode, VmProgram } from './types.js';

/**
 * Silent Poisoning fingerprints (`V2-8c` c-3).
 *
 * `K` stays the node-unseal chain (`computeNodeKeys`). `H_ch` folds catch
 * handlers on top of `K[N]`; `H_full` folds constants on top of `H_ch` and is
 * the only value consumed by `fn.rk` / `f.dk`. `rk`/`eh` never enter the fold.
 * The fold only reads raw record fields, so it never decodes a string.
 */
export interface PoisoningOptions {
  readonly seed: number;
  readonly constRecord: boolean;
}

interface ConstFoldContext {
  readonly table:
    | ReadonlyMap<string, { readonly maskSeed: number }>
    | undefined;
  readonly palette: StringPalette | undefined;
}

/** Normalized handler fold: `[tryStart, tryEnd, catchOffset, catchSlot, catchNode]`. */
export function foldHandlers(
  hash: number,
  nodes: readonly VmNodeCode[],
): number {
  let value = hash >>> 0;
  for (const node of nodes) {
    value = digestMix(value, node.handlers.length);
    for (const handler of node.handlers) {
      value = digestMix(value, handler.tryStart);
      value = digestMix(value, handler.tryEnd);
      value = digestMix(value, handler.catchOffset);
      value = digestMix(value, handler.catchSlot === null ? -1 : handler.catchSlot);
      value = digestMix(value, handler.catchNode ?? -1);
    }
  }
  return value;
}

function foldConst(
  hash: number,
  value: unknown,
  context: ConstFoldContext,
): number {
  if (value === undefined) return digestMix(hash, 0);
  if (value === null) return digestMix(hash, 1);
  if (value === false) return digestMix(hash, 2);
  if (value === true) return digestMix(hash, 3);
  switch (typeof value) {
    case 'string': {
      const entry = context.table?.get(value);
      if (entry !== undefined && context.palette !== undefined) {
        const bytes = maskedPaletteStringBytes(
          value,
          entry.maskSeed,
          context.palette,
        );
        let folded = digestMix(hash, 10);
        folded = digestMix(folded, entry.maskSeed >>> 0);
        folded = digestMix(folded, bytes.length);
        for (const byte of bytes) folded = digestMix(folded, byte);
        return folded;
      }
      return digestMix(digestMix(hash, 13), value.length);
    }
    case 'number': {
      if (Number.isNaN(value)) return digestMix(hash, 6);
      if (value === Infinity) return digestMix(hash, 7);
      if (value === -Infinity) return digestMix(hash, 8);
      if (Object.is(value, -0)) return digestMix(hash, 5);
      if ((value | 0) === value) return digestMix(digestMix(hash, 4), value >>> 0);
      return digestMix(hash, 9);
    }
    case 'bigint':
      return digestMix(hash, 11);
    default:
      return digestMix(hash, 12);
  }
}

export function foldConsts(
  hash: number,
  nodes: readonly VmNodeCode[],
  context: ConstFoldContext,
): number {
  let value = hash >>> 0;
  for (const node of nodes) {
    value = digestMix(value, node.consts.length);
    for (const constant of node.consts) value = foldConst(value, constant, context);
  }
  return value;
}

/**
 * Replaces `fn.rk` with `R_0 ^ H_full` and records `fn.eh = H_full` for every
 * function that `applyRolling` marked with a root key. Functions without a
 * root key have no `H_full` consumer and are left untouched.
 */
export function applyPoisoning(
  program: VmProgram,
  options: PoisoningOptions,
): VmProgram {
  const table = options.constRecord
    ? buildBlindedStringTable(program, options.seed)
    : undefined;
  const palette = table === undefined ? undefined : createStringPalette(table.keys());
  const context: ConstFoldContext = { table, palette };
  let changed = false;
  const functions = program.functions.map((fn, fnId) => {
    if (fn.rootKey === undefined || fn.nodes === undefined || fn.nodes.length === 0) {
      return fn;
    }
    const keys = computeNodeKeys(fn.nodes, fn.chaos);
    let full = foldHandlers(keys[keys.length - 1]!, fn.nodes);
    full = foldConsts(full, fn.nodes, context);
    const rootKey = (deriveSubSeed(options.seed, `rk:${String(fnId)}:0`) ^ full) >>> 0;
    changed = true;
    return { ...fn, rootKey, expectedHash: full };
  });
  return changed ? { ...program, functions } : program;
}
