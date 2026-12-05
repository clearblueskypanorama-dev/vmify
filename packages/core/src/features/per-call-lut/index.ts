import {
  buildKeyChainHelper,
  buildPerCallHelper,
  buildPoisonHelper,
} from '../../codec/runtime-helpers.js';
import { js } from '../../js-ast/builders.js';
import type { RuntimeBuildContext, RuntimeHelperGroupDef } from '../../js-ast/context.js';
import type { SymId } from '../../js-ast/nodes.js';
import type { MeshProfile } from '../../mesh/profile.js';
import { deriveSubSeed } from '../../mutation/seed.js';
import { buildBlindedStringTable, createStringPalette } from '../../pack/blind.js';
import type { FeaturePlugin, RuntimeStartInfo } from '../../pipeline/types.js';

/**
 * Vertical owner of per-call string LUT decoding (`V2-8f`).
 *
 * The plugin owns the `_EK/_PS/_EP/_km/_rv/_ck/_xl` group, the epoch frame
 * fields, the `_ck` reader, the `_xl` release and the `entry.perCallStats`
 * decorator. The emitter only exposes the packed `perCall` flag and the entry
 * decorator seam; the arm control flow keeps calling the core release function.
 */
export interface PerCallLutOptions {
  readonly mode: MeshProfile['keyBlindingMode'];
  readonly seed: number;
  /** The security core restores text from a palette (`V2-8a`). */
  readonly zeroIntrinsicCore: boolean;
}

interface PerCallSymbols {
  readonly ek: SymId;
  readonly ps: SymId;
  readonly ep: SymId;
  readonly km: SymId;
  readonly rv: SymId;
  readonly ck: SymId;
  readonly xl: SymId;
}

export function perCallLutPlugin(
  options: PerCallLutOptions,
): FeaturePlugin<PerCallLutOptions> {
  return {
    id: 'per-call-lut',
    requires: ['key-blinding'],
    createRuntimeHooks(_hookOptions, artifact) {
      const program = artifact.program;
      if (program === undefined) return {};

      let symbols: PerCallSymbols | undefined;
      let hopKey: SymId | undefined;

      const ensureSymbols = (
        ctx: RuntimeBuildContext,
        info: RuntimeStartInfo,
      ): PerCallSymbols => {
        if (symbols !== undefined) return symbols;
        const P = info.program;
        if (info.rolling === true) {
          const keyChain: RuntimeHelperGroupDef = {
            id: 'key-chain',
            stage: 'runtime',
            build(buildCtx) {
              const built = buildKeyChainHelper(buildCtx, { P, rolling: true });
              return { exports: built.symbols, stmts: built.stmts };
            },
          };
          const poison: RuntimeHelperGroupDef = {
            id: 'poison',
            stage: 'runtime',
            build(buildCtx) {
              const built = buildPoisonHelper(buildCtx, { P, keyChain });
              return { exports: built.symbols, stmts: built.stmts };
            },
          };
          hopKey = ctx.useHelperGroup(poison)._hf!;
        }
        const palette =
          info.palette ??
          (info.literal && options.zeroIntrinsicCore
            ? createStringPalette(
                buildBlindedStringTable(program, options.seed).keys(),
              ).chars
            : undefined);
        const group: RuntimeHelperGroupDef = {
          id: 'per-call',
          stage: 'runtime',
          build(buildCtx) {
            const built = buildPerCallHelper(
              buildCtx,
              {
                epochKey: deriveSubSeed(options.seed, 'percall'),
                mode: options.mode,
              },
              palette,
            );
            return { exports: built.symbols, stmts: built.stmts };
          },
        };
        const exports = ctx.useHelperGroup(group);
        symbols = {
          ek: exports._EK!,
          ps: exports._PS!,
          ep: exports._EP!,
          km: exports._km!,
          rv: exports._rv!,
          ck: exports._ck!,
          xl: exports._xl!,
        };
        return symbols;
      };

      return {
        onRuntimeStart(ctx, info) {
          ensureSymbols(ctx, info);
        },
        packedFeatures() {
          return { perCall: true };
        },
        wrapConstRead(next) {
          return (frame, indexExpr) =>
            symbols === undefined
              ? next(frame, indexExpr)
              : js.call(js.id(symbols.ck), [js.id(frame.frame), indexExpr]);
        },
        extraFrameProperties() {
          return symbols === undefined
            ? []
            : [
                { key: 'pk', value: js.lit(0) },
                { key: 'pl', value: js.un('void', js.lit(0)) },
                { key: 'pn', value: js.lit(-1) },
                { key: 'ep', value: js.un('void', js.lit(0)) },
              ];
        },
        onFrameEnter(frameSym, fnIdExpr) {
          if (symbols === undefined) return [];
          const { ek, ps, ep, km } = symbols;
          const epoch = js.id(ep);
          const stats = js.id(ps);
          const key =
            hopKey === undefined
              ? fnIdExpr
              : js.bin('^', js.call(js.id(hopKey), [fnIdExpr]), fnIdExpr);
          return [
            js.ifStmt(js.bin('===', js.prop(epoch, 'n'), js.lit(0)), [
              js.exprStmt(
                js.assign(js.prop(epoch, 'i'), js.bin('+', js.prop(epoch, 'i'), js.lit(1))),
              ),
              js.exprStmt(js.assign(js.prop(epoch, 'q'), js.lit(0))),
              js.exprStmt(js.assign(js.prop(js.prop(epoch, 'l'), 'length'), js.lit(0))),
            ]),
            js.exprStmt(js.assign(js.prop(epoch, 'n'), js.bin('+', js.prop(epoch, 'n'), js.lit(1)))),
            js.exprStmt(
              js.assign(js.prop(stats, 'calls'), js.bin('+', js.prop(stats, 'calls'), js.lit(1))),
            ),
            js.exprStmt(js.assign(js.prop(stats, 'refCount'), js.prop(epoch, 'n'))),
            js.exprStmt(
              js.assign(
                js.prop(js.id(frameSym), 'pk'),
                js.call(js.id(km), [
                  js.id(ek),
                  js.prop(epoch, 'i'),
                  key,
                  js.prop(epoch, 'q'),
                ]),
              ),
            ),
            js.exprStmt(
              js.assign(js.prop(epoch, 'q'), js.bin('+', js.prop(epoch, 'q'), js.lit(1))),
            ),
            js.exprStmt(js.assign(js.prop(js.id(frameSym), 'ep'), epoch)),
          ];
        },
        onFrameRelease(frameSym) {
          return symbols === undefined
            ? []
            : [js.exprStmt(js.call(js.id(symbols.xl), [js.id(frameSym)]))];
        },
        decorateEntry(entrySym) {
          if (symbols === undefined) return [];
          const { ps, ep } = symbols;
          return [
            js.exprStmt(
              js.assign(
                js.prop(js.id(entrySym), 'perCallStats'),
                js.fn(
                  [],
                  [
                    js.ret(
                      js.object([
                        { key: 'calls', value: js.prop(js.id(ps), 'calls') },
                        { key: 'decodes', value: js.prop(js.id(ps), 'decodes') },
                        { key: 'bytes', value: js.prop(js.id(ps), 'bytes') },
                        { key: 'refCount', value: js.prop(js.id(ep), 'n') },
                        {
                          key: 'activeLuts',
                          value: js.prop(js.prop(js.id(ep), 'l'), 'length'),
                        },
                        { key: 'wipes', value: js.prop(js.id(ps), 'wipes') },
                      ]),
                    ),
                  ],
                ),
              ),
            ),
          ];
        },
      };
    },
  };
}
