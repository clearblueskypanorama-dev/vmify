import { js } from '../../js-ast/builders.js';
import type { JsExpr, JsStmt, SymId } from '../../js-ast/nodes.js';
import type {
  DispatcherKernel,
  FeaturePlugin,
  KernelContribution,
  KernelSchedulerSymbols,
} from '../../pipeline/types.js';

/**
 * Vertical owner of post-`await` mesh handoffs (`V2-8f`).
 *
 * The plugin owns the hop budget, the resume helper, the `_sr` hop branch, the
 * frame `aw/hc/vn` flags and `entry.hopStats`. The dispatcher and arm builder
 * only call the kernel seams.
 */
export interface AsyncHopOptions {
  readonly seed: number;
  readonly budget: number;
  readonly allowPrelude: boolean;
}

export function asyncHopPlugin(options: AsyncHopOptions): FeaturePlugin<AsyncHopOptions> {
  return {
    id: 'async-hop',
    createRuntimeHooks() {
      let active = false;
      let run: SymId | undefined;
      let resume: SymId | undefined;
      let hopCounter: SymId | undefined;

      const hopStatements = (syms: KernelSchedulerSymbols): readonly JsStmt[] => {
        const frame = js.id(syms.frame.frame);
        const cap = js.prop(js.id(syms.frame.exec), 'cap');
        const awaitGate = options.allowPrelude ? js.lit(true) : js.prop(frame, 'aw');
        const targetUnvisited = js.bin(
          '===',
          js.bin('&', js.bin('>>>', js.prop(frame, 'vn'), syms.toNode), js.lit(1)),
          js.lit(0),
        );
        const condition = js.bin(
          '&&',
          js.bin('!==', cap, js.lit(null)),
          js.bin(
            '&&',
            js.prop(js.prop(frame, 'fn'), 'a'),
            js.bin(
              '&&',
              awaitGate,
              js.bin(
                '&&',
                js.bin('<', js.prop(frame, 'hc'), js.lit(options.budget)),
                js.bin(
                  '&&',
                  js.bin('!==', syms.toNode, syms.fromNode),
                  js.bin('&&', js.bin('<', syms.toNode, js.lit(32)), targetUnvisited),
                ),
              ),
            ),
          ),
        );
        return [
          js.ifStmt(condition, [
            js.ifStmt(js.bin('<', syms.toNode, js.lit(32)), [
              js.exprStmt(js.assign(
                js.prop(frame, 'vn'),
                js.bin(
                  '>>>',
                  js.bin(
                    '|',
                    js.prop(frame, 'vn'),
                    js.bin('<<', js.lit(1), syms.toNode),
                  ),
                  js.lit(0),
                ),
              )),
            ]),
            js.exprStmt(js.assign(js.prop(frame, 'pc'), syms.toPc)),
            js.exprStmt(js.assign(
              js.prop(frame, 'hc'),
              js.bin('+', js.prop(frame, 'hc'), js.lit(1)),
            )),
            js.ret(js.object([
              { key: 'k', value: js.lit(2) },
              {
                key: 'r',
                value: js.object([
                  { key: 'fs', value: js.id(syms.frame.frames) },
                  { key: 'f', value: frame },
                  { key: 'hk', value: js.lit(1) },
                  {
                    key: 'mc',
                    value: js.bin(
                      '&',
                      js.bin('+', js.prop(frame, 'hc'), js.lit(options.seed)),
                      js.lit(1),
                    ),
                  },
                  { key: 'cap', value: cap },
                ]),
              },
            ])),
          ]),
        ];
      };

      const contribution: KernelContribution = {
        requiresReleaseAll: true,
        topLevelDeclarations() {
          if (hopCounter === undefined) return [];
          return [js.letDecl(hopCounter, js.lit(0))];
        },
        runtimeSupport(syms) {
          if (run === undefined || resume === undefined) return [];
          const support = syms.resume;
          const state = js.id(support.state);
          const frame = js.prop(state, 'f');
          const reopenNode =
            syms.nodePool === undefined
              ? []
              : [
                  js.ifStmt(
                    js.bin('!==', js.prop(js.prop(frame, 'fn'), 'n'), js.void0()),
                    [
                      js.exprStmt(js.assign(
                        js.prop(frame, 'c'),
                        js.call(js.id(syms.nodePool.ne), [
                          js.prop(frame, 'fid'),
                          js.prop(frame, 'nd'),
                        ]),
                      )),
                    ],
                  ),
                ];
          return [js.constDecl(support.hop, js.fn([support.context, support.state], [
            ...reopenNode,
            js.tryStmt(
              [
                js.exprStmt(js.assign(
                  js.id(support.result),
                  js.call(js.id(run), [
                    js.id(support.context),
                    js.object([
                      { key: 'fs', value: js.prop(state, 'fs') },
                      { key: 'cap', value: js.prop(state, 'cap') },
                    ]),
                  ]),
                )),
                js.ifStmt(
                  js.bin('===', js.prop(js.id(support.result), 'k'), js.lit(2)),
                  [
                    js.exprStmt(js.call(js.id(resume), [
                      js.id(support.context),
                      js.prop(js.id(support.result), 'r'),
                    ])),
                  ],
                ),
              ],
              support.error,
              [
                js.exprStmt(js.call(js.id(syms.releaseAll!), [js.prop(state, 'fs')])),
                js.exprStmt(js.call(
                  js.prop(js.prop(state, 'cap'), 'rj'),
                  [js.id(support.error)],
                )),
              ],
            ),
          ]))];
        },
        onResume(syms) {
          if (hopCounter === undefined) return [];
          const scheduled = syms.fresh('srH');
          const schedule = js.fn(
            [],
            [js.ret(js.call(js.id(syms.resume.hop), [js.id(syms.context), js.id(syms.state)]))],
            { isArrow: true },
          );
          return [js.ifStmt(js.prop(js.id(syms.state), 'hk'), [
            js.exprStmt(js.assign(
              js.id(hopCounter),
              js.bin('+', js.id(hopCounter), js.lit(1)),
            )),
            js.constDecl(scheduled, schedule),
            js.ifStmt(
              js.bin(
                '&&',
                js.bin('===', js.prop(js.id(syms.state), 'mc'), js.lit(0)),
                js.bin('===', js.un('typeof', syms.microtask), js.lit('function')),
              ),
              [js.exprStmt(js.call(syms.microtask, [js.id(scheduled)]))],
              [js.exprStmt(js.call(
                js.prop(js.call(js.prop(syms.promise, 'resolve'), []), 'then'),
                [js.id(scheduled)],
              ))],
            ),
            js.ret(),
          ])];
        },
        onAwait(syms) {
          if (!active) return [];
          return [js.exprStmt(js.assign(js.prop(js.id(syms.frame), 'aw'), js.lit(1)))];
        },
        onNodeScheduler(syms) {
          if (!active) return [];
          return hopStatements(syms);
        },
      };

      return {
        installKernel(kernel: DispatcherKernel) {
          if (!kernel.async || !kernel.mesh) return undefined;
          active = true;
          run = kernel.run;
          resume = kernel.resume;
          hopCounter = kernel.fresh('hc');
          return contribution;
        },
        extraFrameProperties() {
          if (!active) return [];
          return [
            { key: 'aw', value: js.lit(0) },
            { key: 'hc', value: js.lit(0) },
            { key: 'vn', value: js.lit(1) },
          ];
        },
        decorateEntry(entrySym) {
          if (!active || hopCounter === undefined) return [];
          return [js.exprStmt(js.assign(
            js.prop(js.id(entrySym), 'hopStats'),
            js.fn([], [js.ret(js.id(hopCounter))], { isArrow: true }),
          ))];
        },
      };
    },
  };
}
