import { detectRuntimeFeatures, type RuntimeFeatures } from './features.js';
import { plainNodeCodes } from './pool.js';
import type { VmProgram } from './types.js';
import { usedOpcodesOfCode } from './used.js';

/**
 * Logical-opcode view of a compiled program (`docs/IR.md` §4.16, `D25`).
 *
 * The emitter needs this after `remapProgramOpcodes` has replaced opcode words
 * with physical ids, so it must be computed before the remap and passed in.
 */
export interface ProgramAnalysis {
  readonly usedOpcodes: ReadonlySet<number>;
  readonly engineOpcodes: ReadonlyMap<number, ReadonlySet<number>>;
  readonly features: RuntimeFeatures;
}

export function analyzeProgram(program: VmProgram): ProgramAnalysis {
  const usedOpcodes = new Set<number>();
  const engineOpcodes = new Map<number, Set<number>>();
  const superops = program.superops;

  program.functions.forEach((fn, fnId) => {
    if (fn.nodes !== undefined && fn.nodes.length > 0) {
      const codes = plainNodeCodes(fn, fnId);
      fn.nodes.forEach((node, nodeIndex) => {
        const code = codes[nodeIndex]!;
        usedOpcodesOfCode(code, usedOpcodes, superops);
        usedOpcodesOfCode(
          code,
          engineSet(engineOpcodes, node.engine ?? fn.engine ?? 0),
          superops,
        );
      });
      return;
    }
    usedOpcodesOfCode(fn.code, usedOpcodes, superops);
    usedOpcodesOfCode(fn.code, engineSet(engineOpcodes, fn.engine ?? 0), superops);
  });

  return {
    usedOpcodes,
    engineOpcodes,
    features: detectRuntimeFeatures(program, usedOpcodes),
  };
}

function engineSet(
  sets: Map<number, Set<number>>,
  engine: number,
): Set<number> {
  let set = sets.get(engine);
  if (set === undefined) {
    set = new Set<number>();
    sets.set(engine, set);
  }
  return set;
}
