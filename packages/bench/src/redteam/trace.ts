import { jsAst, pipeline } from '@vmify/core';

/**
 * `V2-8g` slot trace hook.
 *
 * The hook is injected only into benchmark trace builds. It wraps the physical
 * hot-tier slot access the register arms would otherwise inline, so the
 * harness can compare encoded values against a plaintext baseline build.
 */

export const TRACE_GLOBAL = '__vmify_rt';
/** Free identifier the trace build calls; the harness installs it globally. */
export const TRACE_FN = '_$rt';
export const DEFAULT_TRACE_LIMIT = 250_000;

export interface SlotTraceEvent {
  readonly kind: 0 | 1;
  readonly at: number;
  readonly value: unknown;
}

export interface SlotTrace {
  readonly events: readonly SlotTraceEvent[];
  readonly reads: number;
  readonly writes: number;
  readonly truncated: boolean;
}

export function slotTraceHook(): pipeline.RuntimeHooks {
  const { js } = jsAst;
  const trace = (kind: 0 | 1, at: jsAst.JsExpr, value: jsAst.JsExpr): jsAst.JsExpr =>
    js.call(js.global(TRACE_FN), [js.lit(kind), at, value]);
  return {
    wrapSlotAccess(next) {
      return {
        read: (at) => trace(0, at, next.read(at)),
        write: (at, value) => next.write(at, trace(1, at, value)),
      };
    },
  };
}

export interface TraceComparison {
  readonly compared: number;
  readonly mismatches: number;
  readonly mismatchRate: number;
  /** Both builds executed the same access stream length and shape. */
  readonly aligned: boolean;
}

/** Compares two traces by event position; encoded values count as mismatches. */
export function compareTraces(baseline: SlotTrace, hardened: SlotTrace): TraceComparison {
  const compared = Math.min(baseline.events.length, hardened.events.length);
  let mismatches = 0;
  for (let i = 0; i < compared; i++) {
    const left = baseline.events[i];
    const right = hardened.events[i];
    if (left === undefined || right === undefined) break;
    if (left.kind !== right.kind || left.at !== right.at || !Object.is(left.value, right.value)) {
      mismatches++;
    }
  }
  return {
    compared,
    mismatches,
    mismatchRate: compared === 0 ? 0 : mismatches / compared,
    aligned:
      baseline.events.length === hardened.events.length &&
      baseline.reads === hardened.reads &&
      baseline.writes === hardened.writes,
  };
}
