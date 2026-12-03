import { computeDigestChain } from '../runtime/integrity.js';
import type { VmChaosEdge, VmFunction, VmNodeCode, VmProgram } from '../runtime/types.js';
import type { EngineMaps } from './maps.js';
import { instructionSize } from './spec.js';

/**
 * Rewrites every logical opcode word to the physical id for the owning node's
 * engine. Operands, jump targets and block offsets are untouched, so control
 * flow and digests keep the same shape.
 *
 * Call this only after selective merge/relocation and validation: later
 * scanners (`validateProgram`, `collectUsedOpcodes`) assume logical ids.
 */
export function remapProgramOpcodes(
  program: VmProgram,
  maps: readonly EngineMaps[],
): VmProgram {
  return { functions: program.functions.map((fn) => remapFunction(fn, maps)) };
}

function remapFunction(fn: VmFunction, maps: readonly EngineMaps[]): VmFunction {
  if (fn.nodes !== undefined && fn.nodes.length > 0) {
    const nodes = fn.nodes.map((node) => {
      const engine = node.engine ?? fn.engine ?? 0;
      return { ...node, code: remapCode(node.code, encFor(maps, engine)) };
    });
    const withDigests = nodes.some((node) => node.digest !== undefined)
      ? attachDigests(nodes, fn.chaos)
      : nodes;
    return {
      ...fn,
      code: withDigests[0]!.code,
      nodes: withDigests,
      physical: true,
    };
  }
  return {
    ...fn,
    code: remapCode(fn.code, encFor(maps, fn.engine ?? 0)),
    physical: true,
  };
}

function encFor(maps: readonly EngineMaps[], engine: number): readonly number[] {
  const map = maps[engine];
  if (map === undefined) throw new RangeError(`No ISA map for engine ${String(engine)}`);
  return map.enc;
}

function remapCode(code: Uint16Array, enc: readonly number[]): Uint16Array {
  const remapped = new Uint16Array(code);
  let pc = 0;
  while (pc < remapped.length) {
    const logical = remapped[pc]!;
    remapped[pc] = enc[logical] ?? logical;
    pc += instructionSize(logical);
  }
  return remapped;
}

function attachDigests(
  nodes: readonly VmNodeCode[],
  chaos: readonly VmChaosEdge[] | undefined,
): readonly VmNodeCode[] {
  const digests = computeDigestChain(nodes, chaos);
  return nodes.map((node, index) => ({ ...node, digest: digests[index]! }));
}
