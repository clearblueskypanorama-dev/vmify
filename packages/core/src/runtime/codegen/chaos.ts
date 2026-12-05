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
  /** Emit the 2-lane `(route, key)` result (`V2-8c`). */
  readonly withKey?: boolean;
  /** 32-bit multiply helper name; `Math.imul` when omitted. */
  readonly imul?: string;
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

  const imul = options.imul ?? 'Math.imul';
  const render = (input: readonly string[]): string[] =>
    options.imul === undefined
      ? [...input]
      : input.map((line) => line.replaceAll('Math.imul', imul));

  for (const plugin of plugins) {
    if (plugin.emitPrelude !== undefined) {
      lines.push(...render(plugin.emitPrelude({ seed })));
    }
  }
  lines.push(
    options.withKey === true
      ? '  const _$ch = (en, s, tk, sa, pg, kt) => {'
      : '  const _$ch = (en, s, tk, sa, pg) => {',
  );
  lines.push(`    const z = ${imul}(((sa ^ 42405) | 1) >>> 0, 2654435761) >>> 0;`);
  lines.push('    const s0 = (tk ^ z) >>> 0;');
  if (options.withKey === true) {
    lines.push(
      '    const o = s instanceof Int32Array ? new Int32Array(s) : s instanceof Float64Array ? new Float64Array(s) : new Array(s.length);',
    );
    lines.push(
      '    if (!(s instanceof Int32Array) && !(s instanceof Float64Array)) { for (let i = 0; i < s.length; i++) o[i] = s[i]; }',
    );
  } else {
    lines.push(
      '    const o = s instanceof Int32Array ? new Int32Array(s) : s instanceof Float64Array ? new Float64Array(s) : s.slice();',
    );
  }

  plugins.forEach((plugin, index) => {
    const head = index === 0 ? 'if' : 'else if';
    const plan = options.plans?.get(plugin.id);
    const arm = render(
      plugin.emitArm({ seed, ...(plan === undefined ? {} : { plan }) }),
    );
    lines.push(`    ${head} (en === ${String(plugin.id)}) {`);
    if (options.withKey === true) {
      lines.push('      const q = (() => {');
      lines.push(...arm);
      lines.push('      })();');
      lines.push('      return { s: q.s, o: q.o, k: (q.o ^ kt) >>> 0 };');
    } else {
      lines.push(...arm);
    }
    lines.push('    }');
  });

  lines.push('    throw new RangeError("Bad chaos engine " + en);');
  lines.push('  };');
  return lines;
}
