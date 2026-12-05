import {
  buildIntegrityHelper,
  buildKeyChainHelper,
  buildPoisonHelper,
} from '../../codec/runtime-helpers.js';
import { js } from '../../js-ast/builders.js';
import type { RuntimeBuildContext, RuntimeHelperGroupDef } from '../../js-ast/context.js';
import type { SymId } from '../../js-ast/nodes.js';
import type { TamperPolicy } from '../../runtime/types.js';
import type { FeaturePlugin } from '../../pipeline/types.js';

/**
 * Vertical owner of the `INV-C1` node seal and tamper response (`V2-8f`).
 *
 * The plugin owns the `_V`/`_vf` reader and its key-chain/poison dependencies.
 * `onFrameValidate` is called at the frame-factory digest check, so the helper
 * symbols are allocated at the same point as the former inline emitter code.
 */
export interface IntegritySealOptions {
  readonly tamper: TamperPolicy;
  /** Sealing is enabled for this emission (`profile.seal`). */
  readonly seal: boolean;
  /** Rolling Fetch is active, so the key chain carries node keys (`V2-8c`). */
  readonly rolling: boolean;
}

export function integritySealPlugin(
  options: IntegritySealOptions,
): FeaturePlugin<IntegritySealOptions> {
  return {
    id: 'integrity-seal',
    runAfter: ['chaos-canopy'],
    createRuntimeHooks(_hookOptions, artifact) {
      const program = artifact.program;
      if (program === undefined || !options.seal) return {};
      const hasNodes = program.functions.some(
        (fn) => fn.nodes !== undefined && fn.nodes.length > 0,
      );
      if (!hasNodes) return {};
      const hasChaos = program.functions.some(
        (fn) => fn.chaos !== undefined && fn.chaos.length > 0,
      );
      const computeKeys = options.rolling || options.tamper === 'degrade';
      let group: { readonly V: SymId; readonly vf: SymId } | undefined;

      const ensureGroup = (
        ctx: RuntimeBuildContext,
        P: SymId,
      ): { readonly V: SymId; readonly vf: SymId } => {
        if (group !== undefined) return group;
        const keyChain: RuntimeHelperGroupDef = {
          id: 'key-chain',
          stage: 'runtime',
          build(buildCtx) {
            const built = buildKeyChainHelper(buildCtx, {
              P,
              ...(options.rolling ? { rolling: true } : {}),
            });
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
        const integrity: RuntimeHelperGroupDef = {
          id: 'integrity',
          stage: 'runtime',
          build(buildCtx) {
            const built = buildIntegrityHelper(buildCtx, {
              hasChaos,
              tamper: options.tamper,
              P,
              ...(options.rolling ? { rolling: true } : {}),
              ...(computeKeys ? { poison } : {}),
            });
            return { exports: built.symbols, stmts: built.stmts };
          },
        };
        const exports = ctx.useHelperGroup(integrity);
        group = { V: exports._V!, vf: exports._vf! };
        return group;
      };

      return {
        onFrameValidate(syms, ctx) {
          const current = ensureGroup(ctx, syms.program);
          return [
            js.ifStmt(
              js.bin(
                '&&',
                js.bin('!==', js.prop(js.id(syms.fn), 'n'), js.un('void', js.lit(0))),
                js.bin('===', js.index(js.id(current.V), syms.fnId), js.lit(0)),
              ),
              [js.exprStmt(js.call(js.id(current.vf), [syms.fnId]))],
            ),
          ];
        },
      };
    },
  };
}
