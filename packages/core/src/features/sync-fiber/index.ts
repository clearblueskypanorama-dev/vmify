import { buildFiberHelper, HELPER_LEASE } from '../../codec/runtime-helpers.js';
import { js } from '../../js-ast/builders.js';
import type { RuntimeBuildContext, RuntimeHelperGroupDef } from '../../js-ast/context.js';
import type { JsExpr, JsStmt, SymId } from '../../js-ast/nodes.js';
import type {
  DispatcherKernel,
  FeaturePlugin,
  KernelContribution,
} from '../../pipeline/types.js';

/**
 * Vertical owner of sync cooperative fiber interleaving (`V2-8f`).
 *
 * The plugin owns the slice budget, the decoy scheduler, the `_fs` helper, the
 * reversible `_fl`/`_le` lease and the entry/async wrapping that exposes
 * `fiberStats`. The emitter only offers a dispatcher kernel and node-switch
 * seams; it never branches on `fiber` or decoy fields.
 */
export interface SyncFiberOptions {
  readonly seed: number;
  readonly budget: number;
  readonly ratio: number;
  /** Two-tier reversible decoys (`V2-8e`); needs mesh. */
  readonly reversibleDecoys: boolean;
}

interface LeaseSymbols {
  readonly fl: SymId;
  readonly i32: SymId;
  readonly le: SymId;
}

export function syncFiberPlugin(options: SyncFiberOptions): FeaturePlugin<SyncFiberOptions> {
  return {
    id: 'sync-fiber',
    createRuntimeHooks() {
      let active = false;
      let reversible = false;
      let lastEx: SymId | undefined;
      let fiberLeft: SymId | undefined;
      let fiberHelper: SymId | undefined;
      let lease: LeaseSymbols | undefined;

      const contribution: KernelContribution = {
        packedFeatures() {
          return reversible ? { quiescent: true } : {};
        },
        topLevelDeclarations() {
          if (lastEx === undefined) return [];
          return [js.letDecl(lastEx, js.void0())];
        },
        onDispatcherStart() {
          if (fiberLeft === undefined) return [];
          return [js.letDecl(fiberLeft, js.lit(options.budget))];
        },
        onInstruction() {
          if (fiberLeft === undefined) return [];
          return [js.assignStmt(js.id(fiberLeft), js.bin('-', js.id(fiberLeft), js.lit(1)))];
        },
        onSliceResult(result, execution) {
          if (fiberLeft === undefined || fiberHelper === undefined) return [];
          const refund = js.assignStmt(
            js.id(fiberLeft),
            js.call(js.id(fiberHelper), [
              js.id(execution),
              js.bin('-', js.lit(options.budget), js.id(fiberLeft)),
            ]),
          );
          return [
            js.ifStmt(
              js.bin('===', result, js.lit(2)),
              [refund],
              [js.ifStmt(js.bin('!==', result, js.lit(1)), [js.ret(result)])],
            ),
          ];
        },
        onFrameBuilt(syms) {
          if (lease === undefined) return [];
          return [js.exprStmt(js.call(js.id(lease.le), [js.id(syms.frame), js.id(syms.node), js.lit(0)]))];
        },
        releaseFrame(frame) {
          if (lease === undefined) return [];
          return [js.exprStmt(js.call(js.id(lease.fl), [js.id(frame)]))];
        },
        armInstrumentation(syms) {
          if (lease === undefined) return undefined;
          const frame = js.id(syms.frame);
          const slots = js.id(syms.slots);
          return {
            leaseBarrier: () => [js.exprStmt(js.call(js.id(lease!.fl), [frame]))],
            readSlot(at) {
              return js.cond(
                js.bin('===', at, js.prop(frame, 'ms')),
                js.bin(
                  '|',
                  js.bin('^', js.index(slots, at), js.prop(frame, 'mm')),
                  js.lit(0),
                ),
                js.index(slots, at),
              );
            },
            writeSlot(at, value) {
              const tmp = syms.fresh('t');
              const leaseSlot = js.prop(frame, 'ms');
              return {
                kind: 'block',
                stmts: [
                  js.letDecl(tmp, value),
                  js.ifStmt(js.bin('===', at, leaseSlot), [
                    js.ifStmt(
                      js.call(js.id(lease!.i32), [js.id(tmp)]),
                      [
                        js.exprStmt(js.assign(
                          js.index(slots, at),
                          js.bin('|', js.bin('^', js.id(tmp), js.prop(frame, 'mm')), js.lit(0)),
                        )),
                      ],
                      [
                        js.exprStmt(js.assign(leaseSlot, js.lit(-1))),
                        js.exprStmt(js.assign(js.prop(frame, 'mm'), js.lit(0))),
                        js.exprStmt(js.assign(js.index(slots, at), js.id(tmp))),
                      ],
                    ),
                  ], [
                    js.exprStmt(js.assign(js.index(slots, at), js.id(tmp))),
                  ]),
                ],
              };
            },
          };
        },
        onNodeBeforeSwitch(syms) {
          if (lease === undefined) return [];
          return [js.exprStmt(js.call(js.id(lease.fl), [js.id(syms.frame.frame)]))];
        },
        onNodeAfterSwitch(syms) {
          if (lease === undefined) return [];
          const node = js.index(
            js.prop(js.prop(js.id(syms.frame.frame), 'fn'), 'n'),
            syms.toNode,
          );
          return [
            js.exprStmt(js.call(js.id(lease.le), [
              js.id(syms.frame.frame),
              node,
              js.lit(syms.allowTier2 ? 1 : 0),
            ])),
          ];
        },
        onNodeScheduler(syms) {
          if (fiberHelper === undefined || fiberLeft === undefined) return [];
          const frame = js.id(syms.frame.frame);
          const due = js.bin(
            '&&',
            js.un('!', js.prop(js.prop(frame, 'fn'), 'a')),
            js.bin('<=', js.id(fiberLeft), js.lit(0)),
          );
          const action: JsStmt[] = syms.splitDispatch
            ? [js.ret(js.lit(2))]
            : [js.exprStmt(js.assign(
                js.id(fiberLeft),
                js.call(js.id(fiberHelper), [
                  js.id(syms.frame.exec),
                  js.bin('-', js.lit(options.budget), js.id(fiberLeft)),
                ]),
              ))];
          if (!syms.hasHandlers) {
            return [js.ifStmt(due, action)];
          }
          const bid = syms.fresh('bid');
          return [
            js.ifStmt(due, [
              js.constDecl(bid, js.call(syms.helper('_bi'), [
                js.prop(frame, 'fn'),
                syms.toNode,
                syms.toPc,
              ])),
              js.ifStmt(
                js.bin(
                  '||',
                  js.bin('===', js.id(bid), js.void0()),
                  js.bin(
                    '===',
                    js.call(syms.helper('_ha'), [js.prop(frame, 'fn'), syms.toNode, js.id(bid)]),
                    js.void0(),
                  ),
                ),
                action,
              ),
            ]),
          ];
        },
        wrapEntryExecution(syms) {
          lastEx = syms.continuation;
          return {
            statements: [
              js.constDecl(syms.scratch, syms.execution),
              js.exprStmt(js.assign(js.id(lastEx), js.id(syms.scratch))),
            ],
            call: js.prop(
              js.call(js.id(syms.run), [js.id(syms.context), js.id(syms.scratch)]),
              'v',
            ),
          };
        },
        onAsyncStart(syms) {
          return [js.exprStmt(js.assign(js.id(syms.continuation), js.id(syms.execution)))];
        },
      };

      return {
        installKernel(kernel: DispatcherKernel, ctx: RuntimeBuildContext) {
          if (!kernel.mesh) return undefined;
          active = true;
          reversible = options.reversibleDecoys;
          fiberLeft = kernel.fresh('fl');
          const group: RuntimeHelperGroupDef<{ _fs: SymId }> = {
            id: 'fiber',
            stage: 'runtime',
            build(buildCtx) {
              const built = buildFiberHelper(buildCtx, {
                seed: options.seed,
                budget: options.budget,
                ratio: options.ratio,
              });
              return { exports: { _fs: built.symbols._fs! }, stmts: built.stmts };
            },
          };
          fiberHelper = ctx.useHelperGroup(group)._fs;
          if (reversible) {
            lease = ctx.useHelperGroup(HELPER_LEASE);
          }
          return contribution;
        },
        extraFrameProperties() {
          if (!active || !reversible) return [];
          return [
            { key: 'ms', value: js.lit(-1) },
            { key: 'mm', value: js.lit(0) },
            { key: 'mp', value: js.lit(-1) },
            { key: 'mq', value: js.lit(-1) },
          ];
        },
        decorateEntry(entrySym, ctx) {
          if (!active || lastEx === undefined) return [];
          const st = ctx.freshSym('st');
          return [js.exprStmt(js.assign(
            js.prop(js.id(entrySym), 'fiberStats'),
            js.fn([], [
              js.constDecl(st, js.prop(js.id(lastEx), 'f')),
              js.ret(js.cond(
                js.id(st),
                js.object([
                  { key: 'business', value: js.prop(js.id(st), 'a') },
                  { key: 'maintenance', value: js.prop(js.id(st), 'm') },
                  { key: 'decoy', value: js.prop(js.id(st), 'd') },
                  { key: 'slices', value: js.prop(js.id(st), 'n') },
                ]),
                js.object([
                  { key: 'business', value: js.lit(0) },
                  { key: 'maintenance', value: js.lit(0) },
                  { key: 'decoy', value: js.lit(0) },
                  { key: 'slices', value: js.lit(0) },
                ]),
              )),
            ]),
          ))];
        },
      };
    },
  };
}
