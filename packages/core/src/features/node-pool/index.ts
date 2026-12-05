import { buildKeyChainHelper, buildNodePoolHelper } from '../../codec/runtime-helpers.js';
import { js } from '../../js-ast/builders.js';
import type { RuntimeBuildContext, RuntimeHelperGroupDef } from '../../js-ast/context.js';
import type { SymId } from '../../js-ast/nodes.js';
import type { TamperPolicy } from '../../runtime/types.js';
import type { FeaturePlugin, NodePoolSymbols } from '../../pipeline/types.js';

/**
 * Vertical owner of the sealed resident-node LRU pool (`V2-8f`).
 *
 * The plugin owns the `_na`/`_nr`/`_ne` readers and the initial node-code
 * resolution. Dispatcher and arm control flow stays inline because moving the
 * post-pop `_nr` calls behind a wrapper would change frozen balanced output.
 */
export interface NodePoolOptions {
  readonly seal: boolean;
  readonly tamper: TamperPolicy;
  readonly rolling: boolean;
  readonly maxResidentNodes: number;
}

export function nodePoolPlugin(options: NodePoolOptions): FeaturePlugin<NodePoolOptions> {
  return {
    id: 'node-pool',
    requires: ['integrity-seal'],
    createRuntimeHooks(_hookOptions, artifact) {
      const program = artifact.program;
      if (program === undefined || !options.seal) return {};
      const hasNodes = program.functions.some(
        (fn) => fn.nodes !== undefined && fn.nodes.length > 0,
      );
      if (!hasNodes) return {};
      const computeKeys = options.rolling || options.tamper === 'degrade';
      let codeSym: SymId | undefined;
      let symbols: NodePoolSymbols | undefined;

      const ensureGroup = (ctx: RuntimeBuildContext, P: SymId): NodePoolSymbols => {
        if (symbols !== undefined) return symbols;
        const keyChain: RuntimeHelperGroupDef | undefined = computeKeys
          ? {
              id: 'key-chain',
              stage: 'runtime',
              build(buildCtx) {
                const built = buildKeyChainHelper(buildCtx, {
                  P,
                  ...(options.rolling ? { rolling: true } : {}),
                });
                return { exports: built.symbols, stmts: built.stmts };
              },
            }
          : undefined;
        const nodePool: RuntimeHelperGroupDef = {
          id: 'node-pool',
          stage: 'runtime',
          build(buildCtx) {
            const built = buildNodePoolHelper(buildCtx, {
              maxResidentNodes: options.maxResidentNodes,
              P,
              ...(options.rolling ? { rolling: true } : {}),
              ...(computeKeys ? { computeKeys: true } : {}),
              ...(keyChain === undefined ? {} : { keyChain }),
            });
            return { exports: built.symbols, stmts: built.stmts };
          },
        };
        const exports = ctx.useHelperGroup(nodePool);
        symbols = { na: exports._na!, nr: exports._nr!, ne: exports._ne! };
        return symbols;
      };

      return {
        prepareFrame(ctx) {
          codeSym = ctx.freshSym();
          return { code: codeSym };
        },
        resolveFrameCode(syms, ctx) {
          if (codeSym === undefined) return undefined;
          const current = ensureGroup(ctx, syms.program);
          return {
            sym: codeSym,
            statements: [
              js.constDecl(
                codeSym,
                js.cond(
                  js.bin('!==', js.prop(js.id(syms.fn), 'n'), js.un('void', js.lit(0))),
                  js.call(js.id(current.na), [syms.fnId, js.lit(0)]),
                  js.prop(js.id(syms.node), 'c'),
                ),
              ),
            ],
            symbols: current,
          };
        },
        extraFrameProperties(_fnSym, entryNodeSym) {
          return codeSym === undefined ? [] : [{ key: 'fid', value: js.id(entryNodeSym) }];
        },
      };
    },
  };
}
