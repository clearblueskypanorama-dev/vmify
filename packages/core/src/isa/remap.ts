import { computeDigestChain } from '../runtime/integrity.js';
import type { VmChaosEdge, VmFunction, VmNodeCode, VmProgram } from '../runtime/types.js';
import { deriveSubSeed } from '../mutation/seed.js';
import type { EngineMaps } from './maps.js';
import { instructionSize } from './spec.js';

export interface RemapOptions {
  /** Build seed used to derive per-node Rolling Fetch keys (`V2-8c`). */
  readonly seed?: number;
}

/**
 * Rewrites every logical opcode word to the physical id for the owning node's
 * engine and reorders each instruction's operand words to its operand
 * permutation (`V2-8b-1`). Instruction sizes and `T` operand values are
 * unchanged, so control flow and digests keep the same shape.
 *
 * When a function carries a `rootKey`, cold nodes are additionally masked with
 * `fetchMask(R_k, pc)` (`V2-8c`). Hot nodes stay plaintext.
 *
 * Call this only after selective merge/relocation and validation: later
 * scanners (`validateProgram`, `collectUsedOpcodes`) assume logical ids.
 */
export function remapProgramOpcodes(
  program: VmProgram,
  maps: readonly EngineMaps[],
  options: RemapOptions = {},
): VmProgram {
  const superops = program.superops;
  return {
    ...program,
    functions: program.functions.map((fn, fnId) =>
      remapFunction(fn, maps, superops, fnId, options.seed),
    ),
  };
}

function remapFunction(
  fn: VmFunction,
  maps: readonly EngineMaps[],
  superops: VmProgram['superops'],
  fnId: number,
  seed: number | undefined,
): VmFunction {
  if (fn.nodes !== undefined && fn.nodes.length > 0) {
    const nodes = fn.nodes.map((node, nodeIndex) => {
      const engine = node.engine ?? fn.engine ?? 0;
      const map = mapFor(maps, engine);
      const rootKey =
        seed === undefined || fn.rootKey === undefined || node.rolling !== true
          ? undefined
          : deriveSubSeed(seed, `rk:${String(fnId)}:${String(nodeIndex)}`) >>> 0;
      return { ...node, code: remapCode(node.code, map, superops, rootKey) };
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
    code: remapCode(fn.code, mapFor(maps, fn.engine ?? 0), superops),
    physical: true,
  };
}

function mapFor(maps: readonly EngineMaps[], engine: number): EngineMaps {
  const map = maps[engine];
  if (map === undefined) throw new RangeError(`No ISA map for engine ${String(engine)}`);
  return map;
}

function remapCode(
  code: Uint16Array,
  map: EngineMaps,
  superops: VmProgram['superops'],
  rootKey?: number,
): Uint16Array {
  const remapped = new Uint16Array(code.length);
  let pc = 0;
  while (pc < code.length) {
    const logical = code[pc]!;
    const size = instructionSize(logical, superops);
    const perm = map.operandPerm[logical];
    const physical = map.enc[logical] ?? logical;
    remapped[pc] = rootKey === undefined ? physical : physical ^ fetchMask(rootKey, pc);
    for (let index = 0; index < size - 1; index++) {
      const slot = perm?.[index];
      const word = slot === undefined || slot >= size - 1 ? index : slot;
      remapped[pc + 1 + word] = code[pc + 1 + index]!;
    }
    pc += size;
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

/** `V2-8c` rolling fetch mask; must match the emitted `_im` expression. */
export function fetchMask(dk: number, pc: number): number {
  return (
    (Math.imul((dk ^ Math.imul(pc, 0x9e37)) >>> 0, 0x85ebca6b) >>> 24) &
    255
  );
}
