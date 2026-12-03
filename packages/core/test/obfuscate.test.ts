import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import {
  RegisterBackend,
  compileModule,
  lowerProgram,
  mutation,
  obfuscate,
  runtime,
} from '../src/index.js';

async function importEsm(code: string): Promise<Record<string, unknown>> {
  const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  return (await import(url)) as Record<string, unknown>;
}

describe('Phase 1 end-to-end: obfuscate() selective & full modes', () => {
  it('virtualizes selective "use vmify" sync functions, preserves metadata and CSP safety', async () => {
    const source = `
      export function untouched(x) { return x + 100; }
      export function compute(a, b, c = 5) {
        "use vmify";
        let sum = 0;
        for (let i = 0; i < a; i = (i + 1) | 0) {
          sum = (sum + b + c) | 0;
        }
        return sum;
      }
    `;
    const res = obfuscate(source, { preset: 'balanced', seed: 42 });
    expect(res.metadata.virtualizedFunctions).toEqual(['compute']);
    // Strict CSP contract (RUNTIME_CONTRACT.md §4): zero eval / new Function / DecompressionStream.
    expect(res.code).not.toMatch(/\beval\s*\(/);
    expect(res.code).not.toMatch(/\bnew\s+Function\b/);
    expect(res.code).not.toContain('DecompressionStream');
    // Handler tree-shaking: simple numeric loop emits far fewer than 87 cases.
    const caseCount = (res.code.match(/\bcase\s+\d+:/g) ?? []).length;
    expect(caseCount).toBeGreaterThan(0);
    expect(caseCount).toBeLessThan(20);

    const mod = await importEsm(res.code);
    const compute = mod.compute as (a: number, b: number, c?: number) => number;
    const untouched = mod.untouched as (x: number) => number;
    expect(untouched(5)).toBe(105);
    expect(compute.name).toBe('compute');
    expect(compute.length).toBe(2);
    expect(compute(4, 3)).toBe(32);
    expect(compute(4, 3, 2)).toBe(20);
  });

  it('drops parameter length metadata in hardened preset unless preserveMetadata: true', async () => {
    const source = `export function f(a, b) { "use vmify"; return a + b; }`;
    const hardened = await importEsm(obfuscate(source, { preset: 'hardened' }).code);
    expect((hardened.f as Function).length).toBe(0);
    expect((hardened.f as (a: number, b: number) => number)(10, 20)).toBe(30);

    const preserved = await importEsm(
      obfuscate(source, { preset: 'hardened', preserveMetadata: true }).code,
    );
    expect((preserved.f as Function).length).toBe(2);
  });

  it('supports internal closures, read-only live outer native capture, try/catch/finally, and recursion', async () => {
    const source = `
      let factor = 2;
      export function setFactor(v) { factor = v; }

      export function makeAdder(base) {
        "use vmify";
        return (x) => (base + x) * factor;
      }

      export function fact(n) {
        "use vmify";
        if (n <= 1) return 1;
        return n * fact(n - 1);
      }

      export function safeDivide(a, b) {
        "use vmify";
        const log = [];
        try {
          if (b === 0) throw new Error("zero");
          log.push("ok");
          return [a / b, log.join(",")];
        } catch (e) {
          log.push(e.message);
          return [-1, log.join(",")];
        } finally {
          log.push("fin");
        }
      }
    `;
    const res = obfuscate(source);
    expect(res.metadata.virtualizedFunctions).toEqual(['makeAdder', 'fact', 'safeDivide']);

    const mod = await importEsm(res.code);
    const setFactor = mod.setFactor as (v: number) => void;
    const makeAdder = mod.makeAdder as (b: number) => (x: number) => number;
    const fact = mod.fact as (n: number) => number;
    const safeDivide = mod.safeDivide as (a: number, b: number) => [number, string];

    const add10 = makeAdder(10);
    expect(add10(5)).toBe(30);
    // Live outer native binding update is observed by the virtualized closure.
    setFactor(3);
    expect(add10(5)).toBe(45);

    expect(fact(6)).toBe(720);
    expect(safeDivide(10, 2)).toEqual([5, 'ok']);
    expect(safeDivide(10, 0)).toEqual([-1, 'zero']);
  });

  it('writes back to outer native bindings through the env bridge', async () => {
    const source = `
      let counter = 0;
      export function bump() {
        "use vmify";
        counter += 1;
        return counter;
      }
    `;
    const mod = await importEsm(obfuscate(source).code);
    const bump = mod.bump as () => number;
    expect(bump()).toBe(1);
    expect(bump()).toBe(2);
  });

  it('supports arrow functions preserving lexical this and async functions preserving sync prelude', async () => {
    const source = `
      export const obj = {
        bias: 7,
        makeArrow() {
          return (x, y) => {
            "use vmify";
            return this.bias + x + y;
          };
        },
      };

      export const log = [];
      export async function fetchSum(a, b) {
        "use vmify";
        log.push("sync-prelude");
        const v1 = await Promise.resolve(a);
        log.push("after-await");
        return v1 + b;
      }
    `;
    const res = obfuscate(source);
    const mod = await importEsm(res.code);

    const obj = mod.obj as { makeArrow(): (x: number, y: number) => number };
    const arrow = obj.makeArrow();
    expect(arrow.length).toBe(2);
    expect(arrow(3, 4)).toBe(14);

    const log = mod.log as string[];
    const fetchSum = mod.fetchSum as (a: number, b: number) => Promise<number>;
    const p = fetchSum(10, 20);
    // INV-T3: sync prelude runs synchronously before returning Promise.
    expect(log).toEqual(['sync-prelude']);
    expect(await p).toBe(30);
    expect(log).toEqual(['sync-prelude', 'after-await']);
  });

  it('compiles and executes mode: "full" standalone bundles', async () => {
    const source = `
      const results = [];
      for (let i = 0; i < 4; i++) {
        results.push(() => i);
      }
      globalThis.__vmify_full_test_out = results.map((f) => f()).join(",");
    `;
    const res = obfuscate(source, { mode: 'full' });
    expect(res.code).not.toMatch(/\beval\s*\(/);
    expect(res.code).not.toMatch(/\bnew\s+Function\b/);

    delete (globalThis as Record<string, unknown>).__vmify_full_test_out;
    await importEsm(res.code);
    expect((globalThis as Record<string, unknown>).__vmify_full_test_out).toBe('0,1,2,3');
    delete (globalThis as Record<string, unknown>).__vmify_full_test_out;
  });
});

describe('Phase 1 RegisterBackend (VmBackend contract) & superoperator fusion on official kernels', () => {
  const KERNELS_SRC = `
    export function kernelIntHash(iterations = 100000, seed = 0x811c9dc5) {
      "use vmify";
      let h = seed | 0;
      for (let i = 0; i < iterations; i = (i + 1) | 0) {
        h = (h ^ ((i * 2654435761) | 0)) | 0;
        h = Math.imul(h, 0x01000193);
        h = (h ^ (h >>> 16)) | 0;
        h = ((h << 7) | (h >>> 25)) | 0;
      }
      return h >>> 0;
    }

    export function kernelArrayScan(data) {
      "use vmify";
      let sum = 0;
      let count = 0;
      for (let i = 0; i < data.length; i = (i + 1) | 0) {
        const v = data[i];
        if ((v & 1) === 0) {
          sum = (sum + v) | 0;
          count = (count + 1) | 0;
        } else if (v > 0) {
          sum = (sum - (v >> 2)) | 0;
        } else {
          sum = (sum ^ v) | 0;
        }
      }
      return (sum ^ count) >>> 0;
    }

    export function kernelBranchFsm(transitions = 50000, initialSeed = 0x13579bdf) {
      "use vmify";
      let state = 0;
      let acc = initialSeed | 0;
      for (let i = 0; i < transitions; i = (i + 1) | 0) {
        const token = (acc ^ i) & 7;
        if (state === 0) {
          if (token < 3) { acc = (acc + 17) | 0; state = 1; }
          else if (token < 6) { acc = (acc ^ 0x55aa) | 0; state = 2; }
          else { acc = (acc - 9) | 0; state = 3; }
        } else if (state === 1) {
          if ((token & 1) === 0) { acc = ((acc << 3) ^ token) | 0; state = 2; }
          else { acc = (acc + (i & 255)) | 0; state = 0; }
        } else if (state === 2) {
          if (token === 0 || token === 7) { acc = (acc ^ (acc >>> 5)) | 0; state = 3; }
          else { acc = (acc + 31) | 0; state = 1; }
        } else {
          if (token > 4) { acc = (acc - 13) | 0; state = 0; }
          else { acc = (acc ^ ((i * 3) | 0)) | 0; state = 2; }
        }
      }
      return (acc ^ state) >>> 0;
    }
  `;

  it('mines and fuses superoperators via VmBackend and shrinks bytecode/instructions', () => {
    const plainSrc = KERNELS_SRC.replace(/\bexport\s+/g, '').replace(/"use vmify";/g, '');
    const parsed = parseSync('kernels.mjs', plainSrc, { sourceType: 'module', preserveParens: false });
    const { module } = lowerProgram(parsed.program, { sourceType: 'module' });

    const backend = new RegisterBackend();
    const assignment = {
      nodeId: 0,
      paradigm: 'register' as const,
      variantSeed: 1,
      functions: module.functions,
      assignedBlocks: new Map(),
      slotPermutation: [],
      superopsEnabled: true,
      mbaEnabled: false,
      decoyHandlerRatio: 0,
    };
    const plan = backend.mineSuperoperators(assignment);
    const patternNames = plan.patterns.map((p) => p.name);
    expect(patternNames).toContain('JLT');
    expect(patternNames).toContain('JGT');
    expect(patternNames).toContain('JSEQ');
    expect(patternNames).toContain('JBITNZ');
    expect(patternNames).toContain('ADD_JMP');

    const artifact = backend.compileNode(module, assignment, plan, mutation.createSeededPrng(1));
    expect(artifact.paradigm).toBe('register');
    expect(artifact.rawBytecode.byteLength).toBeGreaterThan(0);
    expect(artifact.usedOpcodes.size).toBeGreaterThan(0);
    expect(artifact.blockOffsets.size).toBeGreaterThan(0);

    // Compare fused vs unfused compiled programs on instruction count.
    const unfused = compileModule(module, { fuse: false });
    const fused = compileModule(module, { fuse: true });
    const unfusedWords = unfused.functions.reduce((sum, f) => sum + f.code.length, 0);
    const fusedWords = fused.functions.reduce((sum, f) => sum + f.code.length, 0);
    expect(fusedWords).toBeLessThan(unfusedWords);

    // Verify in-process VM produces exact native checksum for k-int-hash (fn 1).
    const cUnfused = new Uint32Array(96);
    const cFused = new Uint32Array(96);
    expect(runtime.runVm(unfused, 1, [1000], { counters: cUnfused })).toBe(
      runtime.runVm(fused, 1, [1000], { counters: cFused }),
    );
    expect(runtime.totalInstructions(cFused)).toBeLessThan(runtime.totalInstructions(cUnfused));
  });

  it('produces exact native G-1 checksums from emitted standalone obfuscate() bundle', async () => {
    const res = obfuscate(KERNELS_SRC, { preset: 'fast', seed: 1 });
    const mod = await importEsm(res.code);
    const intHash = mod.kernelIntHash as (iters?: number) => number;
    const arrayScan = mod.kernelArrayScan as (data: Int32Array) => number;
    const branchFsm = mod.kernelBranchFsm as (trans?: number) => number;

    const arr = new Int32Array(100_000);
    let x = 123456789;
    for (let i = 0; i < 100_000; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      arr[i] = x | 0;
    }

    expect(intHash(100_000)).toBe(0x4462370b);
    expect(arrayScan(arr)).toBe(0x2ed62cbc);
    expect(branchFsm(50_000)).toBe(0xf1ef1ecc);
  });
});
