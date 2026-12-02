import { DEFAULT_MAX_CALL_DEPTH } from '../options.js';
import type { PackedProgram } from '../pack/index.js';
import { detectRuntimeFeatures } from './features.js';
import { buildOpcodeCases } from './emit/cases.js';
import { emitAsyncSupport, emitEntryPoint, emitFrame } from './emit/frame.js';
import { emitPrelude } from './emit/prelude.js';
import { serializeFunction } from './emit/serialize.js';
import { emitUnpackDecoder } from './emit/unpack.js';
import type { VmProgram } from './types.js';
import { collectUsedOpcodes } from './used.js';

export interface EmitRuntimeOptions {
  /** Runtime function name invoked by stubs/entry. Default: '__vmify_run'. */
  runtimeFnName?: string;
  /** Maximum virtual call stack depth. Default: 9600. */
  maxCallDepth?: number;
  /**
   * Packed program payload. When present, the function table is decoded at
   * startup instead of being emitted as literals.
   */
  packed?: PackedProgram;
}

/**
 * Generates a self-contained, CSP-safe (zero `eval`/`new Function`),
 * tree-shaken JS Register VM runtime containing ONLY the opcode handlers and
 * helpers referenced by `program`.
 *
 * The pieces live under `emit/`: `serialize` (function literals), `prelude`
 * (helper groups), `cases` (per-domain opcode arms) and `frame` (frames,
 * dispatch loop, async resume, entry point). This function only assembles them
 * in emission order.
 */
export function emitStandaloneRuntime(
  program: VmProgram,
  options: EmitRuntimeOptions = {},
): string {
  const fnName = options.runtimeFnName ?? '__vmify_run';
  const maxCallDepth = options.maxCallDepth ?? DEFAULT_MAX_CALL_DEPTH;
  const used = collectUsedOpcodes(program);
  const features = detectRuntimeFeatures(program, used);

  const lines: string[] = [];
  lines.push(`const ${fnName} = (() => {`);
  if (options.packed !== undefined) {
    lines.push(...emitUnpackDecoder());
    lines.push(
      `  const _P = _u(${JSON.stringify(options.packed.payload)}, ${String(options.packed.key)}, ${options.packed.compressed ? '1' : '0'});`,
    );
  } else {
    lines.push(`  const _P = [${program.functions.map(serializeFunction).join(',')}];`);
  }
  lines.push(`  const _D = ${String(maxCallDepth)};`);
  lines.push(...emitPrelude(features));
  lines.push(...emitFrame(features, buildOpcodeCases(used, features)));
  lines.push(...emitAsyncSupport(features));
  lines.push(...emitEntryPoint(features));
  lines.push('})();');

  return lines.join('\n');
}
