import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileMeshModule } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { runtime } from '../src/index.js';
import { Op } from '../src/isa/spec.js';
import type { VmProgram } from '../src/runtime/types.js';

interface Outcome {
  out: unknown;
  threw: string | null;
}

interface MeshOutcome extends Outcome {
  counters: Uint32Array;
  program: VmProgram;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.constructor.name : `thrown:${typeof error}`;
}

function makeSandbox(): Record<string, unknown> {
  const sandbox = Object.create(globalThis) as Record<string, unknown>;
  sandbox.out = undefined;
  return sandbox;
}

function isPromise(value: unknown): value is Promise<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

async function nativeOutcome(code: string): Promise<Outcome> {
  const sandbox = makeSandbox();
  try {
    const runner = new Function(
      '__sandbox',
      `return (async () => { with (__sandbox) { ${code} } })();`,
    ) as (sandbox: Record<string, unknown>) => Promise<unknown>;
    await runner(sandbox);
    return { out: sandbox.out, threw: null };
  } catch (error) {
    return { out: sandbox.out, threw: errorName(error) };
  }
}

async function meshOutcome(code: string): Promise<MeshOutcome> {
  const sandbox = makeSandbox();
  const counters = new Uint32Array(128);
  const parsed = parseSync('case.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error('fixture does not parse');
  const { module } = lowerProgram(parsed.program, { sourceType: 'module' });
  const program = compileMeshModule(module);
  try {
    const result = runtime.runVm(program, 0, [], { globals: sandbox, counters });
    if (isPromise(result)) await result;
    return { out: sandbox.out, threw: null, counters, program };
  } catch (error) {
    return { out: sandbox.out, threw: errorName(error), counters, program };
  }
}

const CORPUS: { name: string; code: string }[] = [
  {
    name: 'cross-node jump (cold entry, hot loop, cold exit)',
    code: `
      let s = 0;
      for (let i = 0; i < 8; i++) s += i * 3;
      out = s;
    `,
  },
  {
    name: 'cross-node exception (throw in loop, catch outside)',
    code: `
      let s = 0;
      try {
        for (let i = 0; i < 8; i++) {
          if (i === 5) throw new Error("boom");
          s += i;
        }
      } catch (e) {
        s = -1;
      }
      out = s;
    `,
  },
  {
    name: 'finally around a loop with break',
    code: `
      let log = "";
      try {
        for (let i = 0; i < 6; i++) {
          if (i === 2) break;
          log += "x";
        }
      } finally {
        log += "f";
      }
      out = log;
    `,
  },
  {
    name: 'await inside a loop',
    code: `
      let s = 0;
      for (let i = 0; i < 4; i++) {
        s += await Promise.resolve(i + 1);
      }
      out = s;
    `,
  },
  {
    name: 'call from a hot loop and return to the caller node',
    code: `
      function sum(n) {
        let s = 0;
        for (let i = 0; i < n; i++) s += i;
        return s;
      }
      let total = 0;
      for (let i = 0; i < 4; i++) total += sum(i + 1);
      out = total;
    `,
  },
  {
    name: 'recursive call across nodes',
    code: `
      function fact(n) {
        if (n <= 1) return 1;
        let factor = 1;
        for (let i = 0; i < 1; i++) factor = n;
        return factor * fact(n - 1);
      }
      out = fact(6);
    `,
  },
  {
    name: 'nested loops with a labeled break',
    code: `
      let s = 0;
      outer: for (let i = 0; i < 5; i++) {
        for (let j = 0; j < 5; j++) {
          if (i === 3 && j === 2) break outer;
          s += i * 10 + j;
        }
      }
      out = s;
    `,
  },
  {
    name: 'switch inside a loop',
    code: `
      let s = 0;
      for (let i = 0; i < 7; i++) {
        switch (i % 3) {
          case 0: s += 1; break;
          case 1: s += 2; break;
          default: s += 3;
        }
      }
      out = s;
    `,
  },
  {
    name: 'continue through finally inside a loop',
    code: `
      let log = "";
      for (let i = 0; i < 4; i++) {
        try {
          if (i === 1) continue;
          log += "x";
        } finally {
          log += "f";
        }
      }
      out = log;
    `,
  },
  {
    name: 'for-of break closes the iterator',
    code: `
      let s = 0;
      for (const x of [1, 2, 3, 4]) {
        if (x === 3) break;
        s += x;
      }
      out = s;
    `,
  },
  {
    name: 'callee throw unwinds to caller catch across nodes',
    code: `
      function boom(k) {
        let acc = 0;
        for (let i = 0; i < k; i++) {
          if (i === 2) throw new Error("callee:" + k);
          acc += i;
        }
        return acc;
      }
      let res = 0;
      try {
        for (let j = 1; j < 5; j++) {
          res += boom(j);
        }
      } catch (e) {
        res = res * 100 + e.message.length;
      }
      out = res;
    `,
  },
  {
    name: 'callee throw caught inside caller hot loop',
    code: `
      function maybeThrow(k) {
        let s = 0;
        for (let i = 0; i < k; i++) s += i;
        if (k === 2) throw new Error("two");
        return s;
      }
      let total = 0;
      for (let j = 0; j < 4; j++) {
        try {
          total += maybeThrow(j);
        } catch (e) {
          total += 100;
        }
      }
      out = total;
    `,
  },
  {
    name: 'rejected await inside hot loop caught in cold node',
    code: `
      let s = 0;
      try {
        for (let i = 0; i < 4; i++) {
          if (i === 2) {
            s += await Promise.reject(new Error("bad:" + i));
          } else {
            s += await Promise.resolve(i + 1);
          }
        }
      } catch (e) {
        s = s * 10 + e.message.length;
      }
      out = s;
    `,
  },
];

describe('mesh runtime (M2.0)', () => {
  for (const item of CORPUS) {
    it(`matches native execution: ${item.name}`, async () => {
      const native = await nativeOutcome(item.code);
      const mesh = await meshOutcome(item.code);
      expect({ out: mesh.out, threw: mesh.threw }).toEqual(native);
      expect(mesh.program.functions.some((fn) => fn.nodes !== undefined)).toBe(true);
      expect(mesh.counters[Op.MESH_JUMP] ?? 0).toBeGreaterThan(0);
    });
  }
});
