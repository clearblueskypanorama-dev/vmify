import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { collectUsedOpcodes, compileMeshModule } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { validateProgram } from '../src/isa/validate.js';
import { verifyProgramIntegrity } from '../src/runtime/integrity.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';
import {
  NodePool,
  previousNodeDigest,
  programHasSealedNodes,
  sealProgramNodes,
  unsealNodeCode,
} from '../src/runtime/pool.js';
import type { VmProgram } from '../src/runtime/types.js';

const SOURCE = `
  const row = { x: 3 };
  let s = 0;
  for (let i = 0; i < 8; i++) s = (s + row.x + i) | 0;
  out = s;
`;

function compile(): VmProgram {
  const parsed = parseSync('case.mjs', SOURCE, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error('fixture does not parse');
  const module = lowerProgram(parsed.program, { sourceType: 'module' }).module;
  return compileMeshModule(module, {
    fuse: true,
    archetypes: true,
    nodeCount: 3,
    engines: true,
    pi: true,
    integrity: true,
    chaos: true,
    chaosMaxHops: 1,
    seed: 1,
  });
}

function meshFunction(program: VmProgram) {
  const fnId = program.functions.findIndex((fn) => (fn.nodes?.length ?? 0) > 1);
  expect(fnId).toBeGreaterThanOrEqual(0);
  return { fnId, fn: program.functions[fnId]! };
}

describe('node sealing', () => {
  it('seals every mesh node and unseals back to the original code', () => {
    const plain = compile();
    const sealed = sealProgramNodes(plain);
    expect(programHasSealedNodes(sealed)).toBe(true);
    expect(programHasSealedNodes(plain)).toBe(false);

    plain.functions.forEach((fn, fnId) => {
      if (fn.nodes === undefined || fn.nodes.length === 0) return;
      const sealedFn = sealed.functions[fnId]!;
      expect(sealedFn.code).toBe(sealedFn.nodes![0]!.code);
      fn.nodes.forEach((node, nodeIndex) => {
        const sealedNode = sealedFn.nodes![nodeIndex]!;
        expect(sealedNode.sealed).toBe(true);
        expect(sealedNode.code).not.toEqual(node.code);
        const unsealed = unsealNodeCode(
          sealedNode,
          fnId,
          nodeIndex,
          previousNodeDigest(sealedFn, nodeIndex),
        );
        expect(Array.from(unsealed)).toEqual(Array.from(node.code));
      });
    });
  });

  it('is idempotent and keeps the ciphertext digest chain verifiable', () => {
    const sealed = sealProgramNodes(compile());
    expect(sealProgramNodes(sealed)).toBe(sealed);
    expect(() => verifyProgramIntegrity(sealed)).not.toThrow();
    expect(() => verifyProgramIntegrity(sealProgramNodes(compile()))).not.toThrow();
  });

  it('fails integrity when one ciphertext word is mutated', () => {
    const sealed = sealProgramNodes(compile());
    const { fnId, fn } = meshFunction(sealed);
    const node = fn.nodes![0]!;
    const code = node.code.slice();
    code[0] = (code[0]! ^ 1) >>> 0;
    const mutated: VmProgram = {
      functions: sealed.functions.map((candidate, index) =>
        index === fnId
          ? {
              ...candidate,
              code,
              nodes: [{ ...node, code }, ...fn.nodes!.slice(1)],
            }
          : candidate,
      ),
    };
    expect(() => verifyProgramIntegrity(mutated)).toThrow(RangeError);
    // Standalone emitted `_vf` rejects a 1-bit flip in the emitted sealed ciphertext.
    const emitted = emitStandaloneRuntime(sealed, { runtimeFnName: '__tampered_run' });
    const tampered = emitted.replace(
      /c:new Uint16Array\(\[(\d+)/,
      (match, firstWord: string) => match.slice(0, -firstWord.length) + String(Number(firstWord) ^ 1),
    );
    expect(tampered).not.toBe(emitted);
    const run = new Function(`${tampered}\nreturn __tampered_run;`)() as (
      id: number,
      args: unknown[],
      tv: unknown,
      env: Record<string, unknown>,
    ) => unknown;
    expect(() => run(0, [], undefined, { out: undefined })).toThrow(RangeError);
  });

  it('validates and analyses sealed programs through the plaintext view', () => {
    const plain = compile();
    const sealed = sealProgramNodes(plain);
    expect(validateProgram(sealed)).toEqual([]);
    expect(collectUsedOpcodes(sealed)).toEqual(collectUsedOpcodes(plain));
  });

  it('spawns plaintext into the pool without touching the stored ciphertext', () => {
    const sealed = sealProgramNodes(compile());
    const { fnId, fn } = meshFunction(sealed);
    const stored = fn.nodes![0]!.code;
    const stats = {
      spawns: 0,
      evictions: 0,
      wipes: 0,
      softCapOverflows: 0,
      activeNodes: 0,
      totalPins: 0,
    };
    const pool = new NodePool(sealed, 4, stats);
    expect(stats.activeNodes).toBe(0);
    const code = pool.acquire(fnId, 0);
    expect(code).not.toBe(stored);
    expect(Array.from(code)).not.toEqual(Array.from(stored));
    pool.release(fnId, 0);
    expect(stats.totalPins).toBe(0);
    expect(Array.from(stored)).not.toEqual(Array.from(code));
  });
});
