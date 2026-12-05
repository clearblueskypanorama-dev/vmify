import { describe, expect, it } from 'vitest';
import { obfuscate } from '../src/index.js';

/**
 * `V2-5c` runtime lifecycle. Per-call LUTs, async hops and fiber slices are
 * opt-in on the v2 emitter; each fixture compares the emitted bundle with the
 * native result and checks that the expected support was emitted.
 */

const OUT = '__v2_lifecycle_out';
const OUT_REJECT = '__v2_lifecycle_reject';

interface RuntimeEntry {
  perCallStats?: () => {
    refCount: number;
    activeLuts: number;
    calls: number;
    decodes: number;
    wipes: number;
  };
  fiberStats?: () => {
    business: number;
    maintenance: number;
    decoy: number;
  };
}

interface Executed {
  readonly out: unknown;
  readonly entry?: RuntimeEntry;
}

async function execute(code: string, withEntry = false): Promise<Executed> {
  (globalThis as Record<string, unknown>)[OUT] = undefined;
  const source = withEntry ? `${code}\nreturn __vmify_run;` : code;
  const entry = new Function(source)() as RuntimeEntry | undefined;
  await new Promise((resolve) => setTimeout(resolve, 20));
  const out = (globalThis as Record<string, unknown>)[OUT];
  delete (globalThis as Record<string, unknown>)[OUT];
  return { out, ...(withEntry && entry !== undefined ? { entry } : {}) };
}

async function native(code: string): Promise<unknown> {
  (globalThis as Record<string, unknown>)[OUT] = undefined;
  new Function(code)();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const value = (globalThis as Record<string, unknown>)[OUT];
  delete (globalThis as Record<string, unknown>)[OUT];
  return value;
}

describe('v2 per-call LUT (V2-5c)', () => {
  const CODE = `
    function tag(x) { return "pre-" + x + "-post"; }
    out = [tag(1), tag(2), tag(1)];
  `.replaceAll('out =', `${OUT} =`);

  for (const packaging of ['literal', 'packed'] as const) {
    it(`decodes ${packaging} strings lazily and releases the epoch`, async () => {
      const result = obfuscate(CODE, {
        preset: 'balanced',
        mode: 'full',
        packaging,
        perCallDecode: true,
        seed: 5,
      });
      expect(result.code).not.toContain('pre-');
      const executed = await execute(result.code, true);
      expect(executed.out).toEqual(await native(CODE));

      const stats = executed.entry?.perCallStats?.();
      expect(stats?.refCount).toBe(0);
      expect(stats?.activeLuts).toBe(0);
      expect(stats?.calls).toBeGreaterThan(0);
      expect(stats?.decodes).toBeGreaterThan(0);
    });
  }

  it('keeps WTF-8 strings intact', async () => {
    const code = `
      function tag(x) { return "α-" + x + "-😀"; }
      out = [tag(1), tag(2)];
    `.replaceAll('out =', `${OUT} =`);
    const result = obfuscate(code, {
      preset: 'balanced',
      mode: 'full',
      packaging: 'literal',
      perCallDecode: true,
      keyBlindingMode: 'wtf8',
      seed: 2,
    });
    expect(result.code).not.toContain('α-');
    expect((await execute(result.code)).out).toEqual(await native(code));
  });

  it('leaves the per-call path off by default', () => {
    const result = obfuscate(CODE, {
      preset: 'balanced',
      mode: 'full',
      packaging: 'literal',
      seed: 5,
    });
    expect(result.code).not.toContain('_$ck');
    expect(result.code).not.toContain('perCallStats');
  });

  it('decodes merged W,C arms under hardened per-call (V2-0)', async () => {
    const code = `
      function tag(x) { return "m-" + x; }
      out = [tag(1), tag(2)];
    `.replaceAll('out =', `${OUT} =`);
    const result = obfuscate(code, {
      preset: 'hardened',
      mode: 'full',
      packaging: 'literal',
      perCallDecode: true,
      seed: 1,
    });
    expect(result.code).not.toContain('m-');
    expect((await execute(result.code)).out).toEqual(await native(code));
  });

  it('releases per-call state when a hardened async entry rejects (V2-0)', async () => {
    const result = obfuscate(
      `
        async function boom() {
          const s = "async-boom";
          await Promise.resolve();
          throw new Error(s);
        }
        __reject = boom();
      `.replaceAll('__reject =', `${OUT_REJECT} =`),
      {
        preset: 'hardened',
        mode: 'full',
        packaging: 'literal',
        perCallDecode: true,
        seed: 1,
      },
    );
    const source = result.code.replace(/__vmify_run\(0, \[\], void 0\);\s*$/, '');
    const entry = new Function(`${source}\nreturn __vmify_run;`)() as RuntimeEntry;
    const sandbox = Object.create(globalThis) as Record<string, unknown>;
    let rejected: unknown;
    // Hardened zero-intrinsic mode receives env slots as [get, set] pairs.
    sandbox[OUT_REJECT] = [
      () => rejected,
      (value: unknown) => {
        rejected = value;
      },
    ];
    entry(0, [], undefined, sandbox);
    await expect(rejected as Promise<unknown>).rejects.toThrow('async-boom');
    const stats = entry.perCallStats?.();
    expect(stats?.refCount).toBe(0);
    expect(stats?.activeLuts).toBe(0);
  });
});

describe('v2 async mesh hopping (V2-5c)', () => {
  const CODE = `
    async function f(v) {
      let a = (await Promise.resolve(v)) + 1;
      if (a > 2) { a = (a + 3) | 0; } else { a = (a - 1) | 0; }
      let s = 0;
      for (let i = 0; i < 3; i++) s = (s + a) | 0;
      return s;
    }
    f(3).then((v) => { out = v; });
  `.replaceAll('out =', `${OUT} =`);

  it('defers a cross-node handoff without changing the result', async () => {
    const result = obfuscate(CODE, {
      preset: 'balanced',
      mode: 'full',
      packaging: 'literal',
      nodeCount: 3,
      seed: 5,
      profile: { asyncMeshHopping: true, asyncHopBudget: 8 },
    });
    expect(result.code).toContain('hopStats');
    expect((await execute(result.code)).out).toBe(await native(CODE));
  });

  it('keeps the hop path off by default', () => {
    const result = obfuscate(CODE, {
      preset: 'balanced',
      mode: 'full',
      packaging: 'literal',
      nodeCount: 3,
      seed: 5,
    });
    expect(result.code).not.toContain('hopStats');
  });
});

describe('v2 fiber interleaving (V2-5c)', () => {
  const CODE = `
    function f(v) {
      let a = (v + 1) | 0;
      if (a > 2) { a = (a + 3) | 0; } else { a = (a - 1) | 0; }
      let s = 0;
      for (let i = 0; i < 5; i++) s = (s + a) | 0;
      return s;
    }
    out = [f(3), f(0)];
  `.replaceAll('out =', `${OUT} =`);

  it('slices only sync frames and preserves the result', async () => {
    const result = obfuscate(CODE, {
      preset: 'balanced',
      mode: 'full',
      packaging: 'literal',
      nodeCount: 3,
      seed: 5,
      profile: { fiberInterleaving: true, fiberSliceBudget: 8, decoyRatio: 0.15 },
    });
    const executed = await execute(result.code, true);
    expect(executed.out).toEqual(await native(CODE));
    const stats = executed.entry?.fiberStats?.();
    expect(stats?.business).toBeGreaterThan(0);
    expect(stats?.decoy).toBeGreaterThan(0);
    expect((stats?.decoy ?? 0) / (stats?.business ?? 1)).toBeLessThanOrEqual(0.15 + 0.01);
  });

  it('keeps the fiber path off by default', async () => {
    const result = obfuscate(CODE, {
      preset: 'balanced',
      mode: 'full',
      packaging: 'literal',
      nodeCount: 3,
      seed: 5,
    });
    const executed = await execute(result.code, true);
    expect(executed.entry?.fiberStats).toBeUndefined();
  });
});
