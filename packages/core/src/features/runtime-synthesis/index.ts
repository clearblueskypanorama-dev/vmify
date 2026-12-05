import { wrapInt32Mba } from '../../arch/register/mba.js';
import { buildSynthesisHelper } from '../../codec/runtime-helpers.js';
import { js } from '../../js-ast/builders.js';
import type { RuntimeBuildContext, RuntimeHelperGroupDef } from '../../js-ast/context.js';
import type { JsExpr, SymId } from '../../js-ast/nodes.js';
import { printExpression } from '../../js-ast/printer.js';
import type { FeaturePlugin } from '../../pipeline/types.js';

/**
 * Vertical owner of Lv.2 `new Function` handler synthesis (`V2-8f`).
 *
 * The plugin owns the `_sy` support helper, the outer `wrapInt32Binary`
 * interceptor and the `entry.synthesisMode` decorator. The static fallback
 * reuses the same MBA base the handler-mba plugin installs.
 */
export interface RuntimeSynthesisOptions {
  readonly seed: number;
  /** The handler-mba plugin is enabled, so the synthesized source matches it. */
  readonly handlerMba: boolean;
}

const SYNTH_TARGETS = ['ADD_I32', 'SUB_I32', 'BIT_XOR'] as const;
const SYNTH_PROPS = ['a', 's', 'x'] as const;

type SynthOp = (typeof SYNTH_TARGETS)[number];

function synthesisCallExpr(
  sy: SymId,
  op: SynthOp,
  lhs: JsExpr,
  rhs: JsExpr,
): JsExpr {
  const index = SYNTH_TARGETS.indexOf(op);
  return js.call(js.prop(js.id(sy), SYNTH_PROPS[index]!), [lhs, rhs]);
}

export function runtimeSynthesisPlugin(
  options: RuntimeSynthesisOptions,
): FeaturePlugin<RuntimeSynthesisOptions> {
  return {
    id: 'runtime-synthesis',
    runAfter: ['handler-mba'],
    createRuntimeHooks() {
      let sy: SymId | undefined;
      return {
        onRuntimeStart(ctx) {
          const group: RuntimeHelperGroupDef = {
            id: 'synthesis',
            stage: 'runtime',
            build(buildCtx: RuntimeBuildContext) {
              const base = options.handlerMba
                ? wrapInt32Mba(buildCtx.emitInt32Binary, options.seed)
                : buildCtx.emitInt32Binary;
              const built = buildSynthesisHelper(
                (hint) => buildCtx.freshSym(hint),
                {
                  seed: options.seed,
                  expression: (op, left, right) => base(op, left, right),
                  print: (expr) =>
                    printExpression(expr, {
                      nameOf: (sym) => buildCtx.symbolName(sym),
                    }),
                  nameOf: (sym) => buildCtx.symbolName(sym),
                },
              );
              return { exports: built.symbols, stmts: built.stmts };
            },
          };
          sy = ctx.useHelperGroup(group)._sy!;
        },
        wrapInt32Binary(next) {
          return (op, lhs, rhs) => {
            if (sy !== undefined && SYNTH_TARGETS.includes(op)) {
              return synthesisCallExpr(sy, op, lhs, rhs);
            }
            return next(op, lhs, rhs);
          };
        },
        decorateEntry(entrySym) {
          if (sy === undefined) return [];
          return [
            js.exprStmt(
              js.assign(
                js.prop(js.id(entrySym), 'synthesisMode'),
                js.fn([], [js.ret(js.prop(js.id(sy), 'm'))], { isArrow: true }),
              ),
            ),
          ];
        },
      };
    },
  };
}
