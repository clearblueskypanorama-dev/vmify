import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileMeshModule, compileModule } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import { Op } from '../src/isa/spec.js';
import { createSeededPrng } from '../src/mutation/prng.js';
import { deriveSubSeed, normalizeSeed } from '../src/mutation/seed.js';
import {
  base64Decode,
  base64Encode,
  lzssCompress,
  lzssDecompress,
  packProgram,
  unpackProgram,
  xorStream,
} from '../src/pack/index.js';
import { emitStandaloneRuntime } from '../src/runtime/emit.js';
import type { VmFunction, VmProgram } from '../src/runtime/types.js';
import { runVm } from '../src/runtime/vm.js';

function moduleOf(code: string) {
  const parsed = parseSync('pack.mjs', code, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) throw new Error('pack fixture does not parse');
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

function programOf(code: string): VmProgram {
  return compileModule(moduleOf(code));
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
});

describe('program serialization', () => {
  it('round-trips single-node and mesh programs', () => {
    for (const source of SOURCES) {
      const module = moduleOf(source);
      for (const program of [compileModule(module), compileMeshModule(module)]) {
        const packed = packProgram(program, { seed: 7 });
        expect(unpackProgram(packed)).toEqual(program);
      }
    }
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
    it(`matches runVm: ${source.slice(0, 32)}`, async () => {
      const program = programOf(source);
      const packed = packProgram(program, { seed: 0x5eed });
      const code = emitStandaloneRuntime(program, {
        runtimeFnName: '__pack_run',
        packed,
      });
      const factory = new Function(`${code}\nreturn __pack_run;`) as () => (
        id: number,
        args: unknown[],
        thisValue: unknown,
        env?: unknown,
      ) => unknown;
      const run = factory();

      const vmSandbox = Object.create(globalThis) as Record<string, unknown>;
      vmSandbox.out = undefined;
      let vm = runVm(program, 0, [], { globals: vmSandbox });
      if (isPromise(vm)) vm = await vm;

      const packedSandbox = Object.create(globalThis) as Record<string, unknown>;
      packedSandbox.out = undefined;
      let emitted = run(0, [], undefined, packedSandbox);
      if (isPromise(emitted)) emitted = await emitted;

      expect(emitted).toEqual(vm);
      expect(packedSandbox.out).toEqual(vmSandbox.out);
    });
  }
});
