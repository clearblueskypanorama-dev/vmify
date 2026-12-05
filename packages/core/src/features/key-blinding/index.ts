import { buildBlindHelper } from '../../codec/runtime-helpers.js';
import { js } from '../../js-ast/builders.js';
import type {
  RuntimeBuildContext,
  RuntimeHelperGroupDef,
} from '../../js-ast/context.js';
import type { SymId } from '../../js-ast/nodes.js';
import { base64Encode } from '../../pack/base64.js';
import {
  buildBlindedStringTable,
  createStringPalette,
  maskedPaletteStringBytes,
  maskedStringBytes,
  type BlindedStringEntry,
  type StringBlindingMode,
  type StringPalette,
} from '../../pack/blind.js';
import type { FeaturePlugin, RuntimeStartInfo } from '../../pipeline/types.js';

/**
 * Vertical owner of literal string blinding (`V2-8f`).
 *
 * The plugin owns the interned table, the optional palette and the `_bs`
 * pre-table reader. The emitter only offers `onRuntimeStart` (register before
 * the function table) and `wrapConstEmit` (mask a string constant).
 */
export interface KeyBlindingOptions {
  readonly mode: StringBlindingMode;
  readonly seed: number;
  /** The per-call LUT expands `_bs` records (`V2-5c`). */
  readonly perCall: boolean;
  /** Palette-index string records are active (`V2-8c`). */
  readonly recordConst: boolean;
  /** The security core restores text from a palette (`V2-8a`). */
  readonly zeroIntrinsicCore: boolean;
}

export function keyBlindingPlugin(
  options: KeyBlindingOptions,
): FeaturePlugin<KeyBlindingOptions> {
  return {
    id: 'key-blinding',
    createRuntimeHooks(_hookOptions, artifact) {
      const program = artifact.program;
      if (program === undefined) return {};

      let table: ReadonlyMap<string, BlindedStringEntry> | undefined;
      let palette: StringPalette | undefined;
      let blindSymbol: SymId | undefined;

      const ensureTable = (): ReadonlyMap<string, BlindedStringEntry> => {
        if (table !== undefined) return table;
        table = buildBlindedStringTable(program, options.seed);
        palette =
          options.zeroIntrinsicCore && table.size > 0
            ? createStringPalette(table.keys())
            : undefined;
        return table;
      };

      const group: RuntimeHelperGroupDef<{ readonly _bs: SymId }> = {
        id: 'blind',
        stage: 'pre-table',
        build(ctx: RuntimeBuildContext) {
          const built = buildBlindHelper(
            ctx,
            options.mode,
            options.perCall,
            palette?.chars,
            options.recordConst,
          );
          return {
            exports: { _bs: built.symbols['_bs']! },
            stmts: built.stmts,
          };
        },
      };

      return {
        onRuntimeStart(ctx, info: RuntimeStartInfo) {
          if (!info.literal) return;
          const current = ensureTable();
          if (current.size === 0) return;
          blindSymbol = ctx.useHelperGroup(group)._bs;
        },
        wrapConstEmit(next) {
          return (value) => {
            if (typeof value !== 'string') return next(value);
            const entry = ensureTable().get(value);
            if (entry === undefined || blindSymbol === undefined) return next(value);
            const masked =
              palette === undefined
                ? maskedStringBytes(value, entry.maskSeed, options.mode)
                : maskedPaletteStringBytes(value, entry.maskSeed, palette);
            return js.call(js.id(blindSymbol), [
              js.lit(base64Encode(masked)),
              js.lit(entry.maskSeed),
            ]);
          };
        },
      };
    },
  };
}
