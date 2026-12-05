import type { ChaosEngineId, VmProgram } from '../types.js';
import { chaosEngineFor } from '../chaos/registry.js';

/**
 * Emits the standalone Chaos Canopy runners. Engine algorithms come from the
 * registry plugins; the fixed vectors in `emitter-parity.test.ts` keep the
 * compiler, `runVm` and the emitted bundle in step.
 *
 * Only engines referenced by the program are emitted, so a `balanced` program
 * with engine 0 does not ship the `MapQueue` or generator code.
 */
export interface ChaosEmitOptions {
  /** Build seed used for plan-derived arms (`M3.2b`). */
  readonly seed?: number;
  /** Per-engine build plans (`chaosPlans` sidecar); never serialized. */
  readonly plans?: ReadonlyMap<number, unknown>;
}

/** Engine ids referenced by any function's chaos edge table, sorted. */
export function collectChaosEngineIds(program: VmProgram): ChaosEngineId[] {
  const ids = new Set<number>();
  for (const fn of program.functions) {
    for (const edge of fn.chaos ?? []) {
      for (const hop of edge.hops) ids.add(hop.engine);
    }
  }
  return [...ids].sort((left, right) => left - right) as ChaosEngineId[];
}

export function emitChaosSupport(
  engines: readonly ChaosEngineId[],
  options: ChaosEmitOptions = {},
): string[] {
  const lines: string[] = [];
  const seed = options.seed ?? 0;
  const plugins = engines.map((id) => {
    const plugin = chaosEngineFor(id);
    if (plugin === undefined) throw new RangeError(`Bad chaos engine ${String(id)}`);
    return plugin;
  });

  for (const plugin of plugins) {
    if (plugin.emitPrelude !== undefined) lines.push(...plugin.emitPrelude({ seed }));
  }
  lines.push('  const _$ch = (en, s, tk, sa, pg) => {');
  lines.push('    const z = Math.imul(((sa ^ 42405) | 1) >>> 0, 2654435761) >>> 0;');
  lines.push('    const s0 = (tk ^ z) >>> 0;');
  lines.push(
    '    const o = s instanceof Int32Array ? new Int32Array(s) : s instanceof Float64Array ? new Float64Array(s) : s.slice();',
  );

  plugins.forEach((plugin, index) => {
    const head = index === 0 ? 'if' : 'else if';
    const plan = options.plans?.get(plugin.id);
    lines.push(`    ${head} (en === ${String(plugin.id)}) {`);
    lines.push(...plugin.emitArm({ seed, ...(plan === undefined ? {} : { plan }) }));
    lines.push('    }');
  });

  lines.push('    throw new RangeError("Bad chaos engine " + en);');
  lines.push('  };');
  return lines;
}
