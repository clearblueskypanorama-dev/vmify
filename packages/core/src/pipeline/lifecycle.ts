import type { RuntimeBuildContext } from '../js-ast/context.js';
import type { JsExpr, JsStmt, SymId } from '../js-ast/nodes.js';
import type { RuntimeHooks } from './types.js';

/**
 * Canonical frame lifecycle (`V2-3a`).
 *
 * The `V2-0` contract has two invariants that used to be duplicated across the
 * async, pool and per-call emitters:
 * 1. every frame is released exactly once on RET, unwind and cancellation;
 * 2. only this core loop removes a frame from the execution array.
 *
 * Plugins contribute cleanup for one frame symbol; they never touch `fs`.
 */

const id = (sym: SymId): JsExpr => ({ kind: 'id', sym });
const lit = (value: number): JsExpr => ({ kind: 'lit', value });
const bin = (op: string, left: JsExpr, right: JsExpr): JsExpr => ({
  kind: 'bin',
  op,
  left,
  right,
});
const prop = (obj: JsExpr, name: string): JsExpr => ({ kind: 'raw_prop', obj, prop: name });
const call = (callee: JsExpr, args: readonly JsExpr[]): JsExpr => ({
  kind: 'call',
  callee,
  args,
});

/** Symbols the release loop needs; the release function is core-owned. */
export interface FrameReleaseSymbols {
  readonly release: SymId;
  readonly frames: SymId;
}

/** Concatenates every plugin's frame-enter statements in plugin order. */
export function buildFrameEnter(
  hooks: readonly RuntimeHooks[],
  frameSym: SymId,
  fnIdExpr: JsExpr,
  ctx: RuntimeBuildContext,
): readonly JsStmt[] {
  return hooks.flatMap((hook) => hook.onFrameEnter?.(frameSym, fnIdExpr, ctx) ?? []);
}

/** Concatenates every plugin's per-frame cleanup statements in plugin order. */
export function buildFrameRelease(
  hooks: readonly RuntimeHooks[],
  frameSym: SymId,
  ctx: RuntimeBuildContext,
): readonly JsStmt[] {
  return hooks.flatMap((hook) => hook.onFrameRelease?.(frameSym, ctx) ?? []);
}

/**
 * Emits `function release(frame) { ...hooks }`. The function is non-destructive
 * by construction: it only has the frame symbol to work with.
 */
export function buildReleaseFunction(
  hooks: readonly RuntimeHooks[],
  ctx: RuntimeBuildContext,
): { readonly sym: SymId; readonly stmt: JsStmt } {
  const sym = ctx.freshSym('rel');
  const frame = ctx.freshSym('f');
  const body = buildFrameRelease(hooks, frame, ctx);
  return {
    sym,
    stmt: {
      kind: 'decl',
      declKind: 'const',
      bindings: [
        {
          sym,
          init: {
            kind: 'fn',
            params: [frame],
            body,
          },
        },
      ],
    },
  };
}

/**
 * Emits the single destructive loop. Each iteration calls the core-owned
 * release function for the top frame and then pops it, so a throw inside a hook
 * cannot skip another frame's release.
 */
export function buildReleaseFrames(
  syms: FrameReleaseSymbols,
  ctx: RuntimeBuildContext,
): readonly JsStmt[] {
  const frame = ctx.freshSym('f');
  const frames = id(syms.frames);
  const length = prop(frames, 'length');
  const body: JsStmt[] = [
    {
      kind: 'decl',
      declKind: 'const',
      bindings: [
        {
          sym: frame,
          init: { kind: 'index', obj: frames, index: bin('-', length, lit(1)) },
        },
      ],
    },
    { kind: 'expr', expr: call(id(syms.release), [id(frame)]) },
    { kind: 'expr', expr: call(prop(frames, 'pop'), []) },
  ];
  return [{ kind: 'while', test: bin('>', length, lit(0)), body }];
}
