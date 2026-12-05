import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { emitRegisterRuntime } from '../src/arch/register/emitter.js';
import { lowerProgram } from '../src/ir/lower.js';
import { runOracle } from '../src/ir/oracle.js';
import type { ModuleIR } from '../src/ir/types.js';
import { Op } from '../src/isa/spec.js';
import { createSeededPrng } from '../src/mutation/prng.js';
import { deriveSubSeed, normalizeSeed } from '../src/mutation/seed.js';
import {
  base64Decode,
  base64Encode,
  deserializeProgram,
  lzssCompress,
  lzssDecompress,
  packProgram,
  serializeProgram,
  unpackProgram,
  xorStream,
} from '../src/pack/index.js';
import { buildBlindedStringTable, createStringPalette } from '../src/pack/blind.js';
import type { PipelineRecipe } from '../src/pipeline/presets.js';
import { runRegisterPipeline } from '../src/pipeline/register.js';
import type { VmFunction, VmProgram } from '../src/runtime/types.js';

function moduleOf(code: string): ModuleIR {
  const parsed = parseSync('pack.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error('pack fixture does not parse');
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

const RECIPE: PipelineRecipe = {
  version: 'v2',
  nodeCount: 1,
  fuse: true,
  dynamicSuperops: false,
};

function programOf(code: string, nodeCount = 1): VmProgram {
  return runRegisterPipeline(moduleOf(code), RECIPE, { seed: 0, nodeCount }).compilation.program;
}

function isPromise(value: unknown): value is Promise<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

const SOURCES = [
  `let s = 0; for (let i = 0; i < 8; i++) s += i * 3; out = s;`,
  `let s = 0; try { for (let i = 0; i < 8; i++) { if (i === 5) throw new Error("x"); s += i; } } catch (e) { s = -1; } out = s;`,
  `function sum(n) { let s = 0; for (let i = 0; i < n; i++) s += i; return s; } out = sum(5);`,
  `class A { m() { return 4; } } class B extends A { m() { return super.m() + 1; } } out = new B().m();`,
  `function counter() { let n = 0; return () => ++n; } const next = counter(); next(); out = next();`,
  `async function f() { return (await Promise.resolve(7)) + 1; } out = f();`,
];

describe('packer primitives', () => {
  it('round-trips LZSS, base64 and rolling XOR', () => {
    const prng = createSeededPrng(0x1234_5678);
    for (let round = 0; round < 80; round++) {
      const length = prng.nextInt(3000);
      const bytes = new Uint8Array(length);
      const repetitive = round % 3 === 0;
      for (let i = 0; i < length; i++) {
        bytes[i] = repetitive ? (i * 7) & 0xff : prng.nextInt(256);
      }
      expect(lzssDecompress(lzssCompress(bytes))).toEqual(bytes);
      expect(base64Decode(base64Encode(bytes))).toEqual(bytes);
      expect(xorStream(xorStream(bytes, 0xdead_beef), 0xdead_beef)).toEqual(bytes);
    }
  });

  it('handles empty and non-multiple-of-three payloads', () => {
    for (const length of [0, 1, 2, 3, 4, 5, 17, 1023, 1024, 1025]) {
      const bytes = Uint8Array.from({ length }, (_, index) => (index * 11) & 0xff);
      expect(base64Decode(base64Encode(bytes))).toEqual(bytes);
      expect(lzssDecompress(lzssCompress(bytes))).toEqual(bytes);
    }
  });

  it('derives independent, deterministic sub-seeds', () => {
    expect(normalizeSeed('seed')).toBe(normalizeSeed('seed'));
    expect(deriveSubSeed(7, 'pack')).toBe(deriveSubSeed(7, 'pack'));
    expect(deriveSubSeed(7, 'pack')).not.toBe(deriveSubSeed(7, 'router'));
    expect(deriveSubSeed(7, 'pack')).not.toBe(deriveSubSeed(8, 'pack'));
  });

  it('guards xorshift32 against the zero fixed point', () => {
    const sample = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const masked = xorStream(sample, 0);
    expect(masked).not.toEqual(sample);
    expect(xorStream(masked, 0)).toEqual(sample);
  });
});

describe('program serialization', () => {
  it('round-trips single-node and mesh programs', () => {
    for (const source of SOURCES) {
      for (const program of [programOf(source, 1), programOf(source, 2)]) {
        const packed = packProgram(program, { seed: 7 });
        expect(unpackProgram(packed)).toEqual(program);
      }
    }
  });

  it('round-trips constRecord palette strings', () => {
    const program = programOf('out = "hello" + "世界";');
    const palette = createStringPalette(buildBlindedStringTable(program, 7).keys());
    const bytes = serializeProgram(program, { seed: 7, palette });
    expect(bytes[0]).toBe(6);
    expect(deserializeProgram(bytes, { palette: palette.chars })).toEqual(program);
    expect(() => deserializeProgram(bytes)).toThrow(/palette/);
    const packed = packProgram(program, { seed: 7, palette });
    expect(unpackProgram(packed, { palette: palette.chars })).toEqual(program);
  });

  it('round-trips root keys and 2-lane hop keys', () => {
    const fn: VmFunction = {
      code: Uint16Array.from([Op.RET, 0]),
      consts: [],
      slotCount: 1,
      paramCount: 0,
      capturedSlots: [],
      rootKey: 0x12345678,
      chaos: [
        {
          hops: [
            {
              engine: 0,
              ticket: 7,
              prog: Uint8Array.from([1, 2, 3]),
              key: 0xdeadbeef,
            },
          ],
        },
      ],
    };
    const restored = unpackProgram(packProgram({ functions: [fn] }, { seed: 1 }));
    expect(restored.functions[0]!.rootKey).toBe(0x12345678);
    expect(restored.functions[0]!.chaos?.[0]?.hops[0]?.key).toBe(0xdeadbeef);
  });

  it('preserves special constants exactly', () => {
    const fn: VmFunction = {
      code: Uint16Array.from([Op.RET, 0]),
      consts: [
        undefined,
        null,
        false,
        true,
        NaN,
        Infinity,
        -Infinity,
        -0,
        3.5,
        '한글',
        'a\uD800b',
        12345678901234567890n,
        /x+/gi,
      ],
      slotCount: 1,
      paramCount: 0,
      capturedSlots: [],
    };
    const unpacked = unpackProgram(packProgram({ functions: [fn] }, { seed: 1 }));
    const consts = unpacked.functions[0]!.consts;
    expect(consts[0]).toBeUndefined();
    expect(consts[1]).toBeNull();
    expect(consts[2]).toBe(false);
    expect(consts[3]).toBe(true);
    expect(Number.isNaN(consts[4])).toBe(true);
    expect(consts[5]).toBe(Infinity);
    expect(consts[6]).toBe(-Infinity);
    expect(Object.is(consts[7], -0)).toBe(true);
    expect(consts[8]).toBe(3.5);
    expect(consts[9]).toBe('한글');
    expect(consts[10]).toBe('a\uD800b');
    expect(consts[11]).toBe(12345678901234567890n);
    expect(consts[12]).toEqual(/x+/gi);
  });

  it('compresses large payloads and changes with the seed', () => {
    const many = Array.from(
      { length: 120 },
      (_, index) =>
        `function f${String(index)}(x) { let s = x; for (let j = 0; j < 4; j++) s = (s * 3 + j) | 0; return s; }`,
    ).join('\n');
    const program = programOf(`${many}\nout = f0(1);`);
    const packed = packProgram(program, { seed: 3 });
    expect(packed.serializedBytes).toBeGreaterThan(1024);
    expect(packed.compressed).toBe(true);
    expect(packed.packedBytes).toBeLessThan(packed.serializedBytes);
    expect(unpackProgram(packed)).toEqual(program);

    const same = packProgram(program, { seed: 3 });
    const other = packProgram(program, { seed: 4 });
    expect(same.payload).toBe(packed.payload);
    expect(other.payload).not.toBe(packed.payload);
    expect(other.key).not.toBe(packed.key);
  });
});

describe('packed standalone runtime', () => {
  for (const source of SOURCES) {
    it(`matches the IR oracle: ${source.slice(0, 32)}`, async () => {
      const module = moduleOf(source);
      const program = programOf(source);
      const packed = packProgram(program, { seed: 0x5eed });
      const code = emitRegisterRuntime(program, {
        runtimeFnName: '__pack_run',
        packed,
        seed: 0,
      });
      const factory = new Function(`${code}\nreturn __pack_run;`) as () => (
        id: number,
        args: unknown[],
        thisValue: unknown,
        env?: unknown,
      ) => unknown;
      const run = factory();

      const oracleSandbox = Object.create(globalThis) as Record<string, unknown>;
      oracleSandbox.out = undefined;
      let oracle = runOracle(module, 0, [], { globals: oracleSandbox });
      if (isPromise(oracle)) oracle = await oracle;

      const packedSandbox = Object.create(globalThis) as Record<string, unknown>;
      packedSandbox.out = undefined;
      let emitted = run(0, [], undefined, packedSandbox);
      if (isPromise(emitted)) emitted = await emitted;

      expect(emitted).toEqual(oracle);
      expect(packedSandbox.out).toEqual(oracleSandbox.out);
    });
  }

  it('executes LZSS-compressed packed runtime and omits LZSS loop when uncompressed', async () => {
    const many = Array.from(
      { length: 120 },
      (_, index) =>
        `function f${String(index)}(x) { let s = x; for (let j = 0; j < 4; j++) s = (s * 3 + j) | 0; return s; }`,
    ).join('\n');
    const module = moduleOf(`${many}\nout = f0(1) + f119(2);`);
    const program = programOf(`${many}\nout = f0(1) + f119(2);`);
    const packed = packProgram(program, { seed: 3 });
    expect(packed.compressed).toBe(true);
    const code = emitRegisterRuntime(program, {
      runtimeFnName: '__pack_lzss',
      packed,
      seed: 0,
    });
    // The LZSS stage re-wraps the decoded buffer, so compressed output has two
    // `Uint8Array.from` calls (base64 + LZSS) while plain output has one.
    expect(code.match(/Uint8Array\.from\(/g)).toHaveLength(2);

    const factory = new Function(`${code}\nreturn __pack_lzss;`) as () => (
      id: number,
      args: unknown[],
      thisValue: unknown,
      env?: unknown,
    ) => unknown;
    const oracleSandbox = Object.create(globalThis) as Record<string, unknown>;
    oracleSandbox.out = undefined;
    runOracle(module, 0, [], { globals: oracleSandbox });

    const packedSandbox = Object.create(globalThis) as Record<string, unknown>;
    packedSandbox.out = undefined;
    factory()(0, [], undefined, packedSandbox);
    expect(packedSandbox.out).toBe(oracleSandbox.out);

    const tinyProgram = programOf('out = 1 + 2;');
    const tinyPacked = packProgram(tinyProgram, { seed: 3 });
    expect(tinyPacked.compressed).toBe(false);
    const tinyCode = emitRegisterRuntime(tinyProgram, {
      runtimeFnName: '__pack_plain',
      packed: tinyPacked,
      seed: 0,
    });
    expect(tinyCode.match(/Uint8Array\.from\(/g)).toHaveLength(1);
  });

  it('executes packed mesh programs with cross-node jump, catch and await', async () => {
    const meshSources = [
      `let s = 0; for (let i = 0; i < 8; i++) s += i * 3; out = s;`,
      `let s = 0; try { for (let i = 0; i < 8; i++) { if (i === 5) throw new Error("boom"); s += i; } } catch (e) { s = -1; } out = s;`,
      `let s = 0; for (let i = 0; i < 4; i++) s += await Promise.resolve(i + 1); out = s;`,
    ];
    for (const source of meshSources) {
      const module = moduleOf(source);
      const program = programOf(source, 2);
      expect(program.functions.some((fn) => fn.nodes !== undefined)).toBe(true);
      const packed = packProgram(program, { seed: 9 });
      const code = emitRegisterRuntime(program, {
        runtimeFnName: '__pack_mesh',
        packed,
        seed: 0,
      });
      const factory = new Function(`${code}\nreturn __pack_mesh;`) as () => (
        id: number,
        args: unknown[],
        thisValue: unknown,
        env?: unknown,
      ) => unknown;

      const oracleSandbox = Object.create(globalThis) as Record<string, unknown>;
      oracleSandbox.out = undefined;
      let oracle = runOracle(module, 0, [], { globals: oracleSandbox });
      if (isPromise(oracle)) oracle = await oracle;

      const packedSandbox = Object.create(globalThis) as Record<string, unknown>;
      packedSandbox.out = undefined;
      let emitted = factory()(0, [], undefined, packedSandbox);
      if (isPromise(emitted)) emitted = await emitted;

      expect(emitted).toEqual(oracle);
      expect(packedSandbox.out).toEqual(oracleSandbox.out);
    }
  });
});
