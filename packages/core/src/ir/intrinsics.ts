import type { BasicBlock, FunctionIR, ModuleIR } from './types.js';

/**
 * Profile-gated intrinsic lowering (`V2-8d`).
 *
 * `lowerProgram` always records an unshadowed `Math.imul(a, b)` as
 * `CALL_METHOD` with `intrinsic: 'math.imul'`, keeping the IR preset
 * independent so a `PreparedModule` can be synthesized at any preset. Profiles
 * with the zero-intrinsic core rewrite that call to the native `IMUL32` op so
 * the register runtime uses its own `_im` multiply instead of a hookable
 * `Math.imul` read.
 */

function rewriteBlock(block: BasicBlock): BasicBlock {
  let changed = false;
  const ops = block.ops.map((op) => {
    if (op.op !== 'CALL_METHOD' || op.intrinsic !== 'math.imul' || op.argCount !== 2) {
      return op;
    }
    changed = true;
    return {
      op: 'IMUL32' as const,
      dst: op.dst,
      a: op.argStartSlot,
      b: op.argStartSlot + 1,
    };
  });
  return changed ? { ...block, ops } : block;
}

function rewriteFunction(fn: FunctionIR): FunctionIR {
  let changed = false;
  const blocks = fn.blocks.map((block) => {
    const next = rewriteBlock(block);
    if (next !== block) changed = true;
    return next;
  });
  return changed ? { ...fn, blocks } : fn;
}

/** Rewrites marked `Math.imul` calls; functions without a match keep identity. */
export function lowerIntrinsicCalls(module: ModuleIR): ModuleIR {
  let changed = false;
  const functions = module.functions.map((fn) => {
    const next = rewriteFunction(fn);
    if (next !== fn) changed = true;
    return next;
  });
  return changed ? { ...module, functions } : module;
}
