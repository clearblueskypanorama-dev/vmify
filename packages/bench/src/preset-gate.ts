import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  compileMeshModule,
  compileModule,
  lowerProgram,
  mesh,
  obfuscate,
  prepareIR,
  runtime,
  synthesizeFromIR,
  type MeshProfile,
  type PreparedModule,
} from '@vmify/core';
import { parseSync } from 'oxc-parser';
import { createArrayScanInput } from './kernels.js';
import { percentile } from './runner.js';
import { measureCodeSize, type SizeMetrics } from './size.js';

/**
 * `M2.5` G-2 gates: preset measurement path, two-seed hamming distance,
 * deterministic synthesis, plaintext key exposure and selective stub size.
 */

/** No `export` so the whole module lowers into a mesh program directly. */
export const HOT_SOURCE = `
function compute(n, seed) {
  let h = seed | 0;
  for (let i = 0; i < n; i = (i + 1) | 0) {
    h = (h ^ ((i * 2654435761) | 0)) | 0;
    h = Math.imul(h, 0x01000193);
    h = (h ^ (h >>> 16)) | 0;
    h = ((h << 7) | (h >>> 25)) | 0;
  }
  return h >>> 0;
}
function scan(data) {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < data.length; i++) {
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
globalThis.__vmify_hot = compute(1000, 1);
`;

/** One selective target, four outer captures, and a native `for (let)` site. */
export const SELECTIVE_STUB_FIXTURE = `
let factor = 3;
const offset = 4;
var total = 0;
let label = "base";
function helper(n) { return n + offset; }
export function step(limit) {
  "use vmify";
  let sum = 0;
  for (let i = 0; i < limit; i++) sum = (sum + helper(i) * factor) | 0;
  total = sum + offset;
  return label + ":" + total;
}
export function read() {
  "use vmify";
  return total + factor;
}
`;

export interface HammingReport {
  /** Bit-weighted ratio over equally sized sealed nodes. */
  sealedRatio: number;
  /** Compared words / largest node word count. */
  sealedCoverage: number;
  /** Ticket popcount / compared ticket bits. */
  ticketRatio: number;
  hopsCompared: number;
  /** Hops whose `prog` differs (different length counts as mutated). */
  progMutations: number;
}

function popcount(value: number): number {
  let x = value >>> 0;
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  x = (x + (x >>> 4)) & 0x0f0f0f0f;
  return Math.imul(x, 0x01010101) >>> 24;
}

/** Mirrors `compileForPreset` in `packages/core/src/prepared.ts`. */
export function compilePresetProgram(
  source: string,
  preset: 'fast' | 'balanced' | 'hardened',
  seed: number,
  features: {
    dynamicSuperops?: boolean;
    profile?: MeshProfile;
    chaosPlans?: ReadonlyMap<number, unknown>;
  } = {},
): runtime.VmProgram {
  const parsed = parseSync('bench.mjs', source, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) {
    throw new SyntaxError(parsed.errors[0]?.message ?? 'failed to parse benchmark source');
  }
  const { module } = lowerProgram(parsed.program, { sourceType: 'module' });
  if (preset === 'fast') return compileModule(module, { fuse: true });
  const profile = features.profile ?? mesh.resolveMeshProfile(preset);
  const chaosEngines = profile.chaos.engines.map((name) => runtime.chaosEngineIdFor(name));
  const chaosPlans = features.chaosPlans ?? runtime.buildChaosPlans(seed, chaosEngines);
  return compileMeshModule(module, {
    fuse: true,
    archetypes: true,
    nodeCount: preset === 'balanced' ? 3 : 4,
    engines: profile.engines,
    pi: profile.pi,
    integrity: profile.integrity,
    chaos: profile.chaos.enabled,
    chaosMaxHops: profile.chaos.maxHops,
    chaosEngines,
    chaosBudgetBytes: profile.chaos.budgetBytes,
    boundaryEntanglement: profile.chaos.boundaryEntanglement,
    chaosPlans,
    dynamicSuperops: features.dynamicSuperops ?? profile.dynamicSuperops,
    seed,
  });
}

/** Static property key fixture covering member access, object literals, and class methods. */
export const KEY_EXPOSURE_FIXTURE = `
class Counter {
  constructor() {
    this.stepSize = 2;
  }
  bump(box) {
    const label = "not-a-property-key";
    const meta = { tag: label, weight: box.value + this.stepSize };
    return meta.weight;
  }
}
const c = new Counter();
globalThis.__vmify_key_out = c.bump({ value: 5 });
`;

/**
 * Committed Phase 2 plaintext property-key exposure baselines (`D17`).
 * CI enforces `exposed ⊆ baseline` (one-way non-regression guard until G-3 key blinding).
 */
export const KEY_EXPOSURE_BASELINES = {
  hot: ['__vmify_hot', 'imul', 'length'] as readonly string[],
  structured: ['__vmify_key_out', 'bump', 'constructor', 'stepSize', 'tag', 'value', 'weight'] as readonly string[],
} as const;

export function measureTwoSeedHamming(
  source = HOT_SOURCE,
  preset: 'balanced' | 'hardened' = 'balanced',
): HammingReport {
  const left = runtime.sealProgramNodes(compilePresetProgram(source, preset, 1));
  const right = runtime.sealProgramNodes(compilePresetProgram(source, preset, 2));

  let differingBits = 0;
  let comparedBits = 0;
  let comparedWords = 0;
  let totalWords = 0;
  for (let fnId = 0; fnId < Math.min(left.functions.length, right.functions.length); fnId++) {
    const leftNodes = left.functions[fnId]!.nodes ?? [];
    const rightNodes = right.functions[fnId]!.nodes ?? [];
    for (let nodeIndex = 0; nodeIndex < Math.min(leftNodes.length, rightNodes.length); nodeIndex++) {
      const leftCode = leftNodes[nodeIndex]!.code;
      const rightCode = rightNodes[nodeIndex]!.code;
      totalWords += Math.max(leftCode.length, rightCode.length);
      if (leftCode.length !== rightCode.length) continue;
      comparedWords += leftCode.length;
      for (let word = 0; word < leftCode.length; word++) {
        differingBits += popcount((leftCode[word]! ^ rightCode[word]!) & 0xffff);
        comparedBits += 16;
      }
    }
  }

  let ticketBits = 0;
  let ticketTotal = 0;
  let hopsCompared = 0;
  let progMutations = 0;
  for (let fnId = 0; fnId < Math.min(left.functions.length, right.functions.length); fnId++) {
    const leftEdges = left.functions[fnId]!.chaos ?? [];
    const rightEdges = right.functions[fnId]!.chaos ?? [];
    for (let edge = 0; edge < Math.min(leftEdges.length, rightEdges.length); edge++) {
      const leftHops = leftEdges[edge]!.hops;
      const rightHops = rightEdges[edge]!.hops;
      for (let hop = 0; hop < Math.min(leftHops.length, rightHops.length); hop++) {
        hopsCompared++;
        ticketBits += popcount(leftHops[hop]!.ticket ^ rightHops[hop]!.ticket);
        ticketTotal += 32;
        const leftProg = leftHops[hop]!.prog;
        const rightProg = rightHops[hop]!.prog;
        if (leftProg.length !== rightProg.length) {
          progMutations++;
          continue;
        }
        for (let byte = 0; byte < leftProg.length; byte++) {
          if (leftProg[byte] !== rightProg[byte]) {
            progMutations++;
            break;
          }
        }
      }
    }
  }

  return {
    sealedRatio: comparedBits === 0 ? 0 : differingBits / comparedBits,
    sealedCoverage: totalWords === 0 ? 0 : comparedWords / totalWords,
    ticketRatio: ticketTotal === 0 ? 0 : ticketBits / ticketTotal,
    hopsCompared,
    progMutations,
  };
}

export function assertSameSeedDeterminism(
  source = SELECTIVE_STUB_FIXTURE,
  options: { preset?: 'fast' | 'balanced' | 'hardened'; seed?: number } = {},
): { code: string; roundTripCode: string } {
  const preset = options.preset ?? 'balanced';
  const seed = options.seed ?? 7;
  const first = obfuscate(source, { preset, seed });
  const second = obfuscate(source, { preset, seed });
  const prepared = prepareIR(source);
  const copy = JSON.parse(JSON.stringify(prepared)) as PreparedModule;
  const roundTripCode = synthesizeFromIR(copy, { preset, seed }).code;
  return { code: first.code, roundTripCode };
}

function forEachChild(node: Record<string, unknown>, visit: (child: Record<string, unknown>) => void): void {
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (entry !== null && typeof entry === 'object') visit(entry as Record<string, unknown>);
      }
      continue;
    }
    if (value !== null && typeof value === 'object' && typeof (value as { type?: unknown }).type === 'string') {
      visit(value as Record<string, unknown>);
    }
  }
}

/** Static property keys: member access, object literal keys, class member names. */
export function collectStaticPropertyKeys(source: string): string[] {
  const parsed = parseSync('keys.mjs', source, { sourceType: 'module', preserveParens: false });
  if (parsed.errors.length > 0) {
    throw new SyntaxError(parsed.errors[0]?.message ?? 'failed to parse key fixture');
  }
  const keys = new Set<string>();
  const walk = (node: Record<string, unknown>): void => {
    if (node.computed !== true) {
      if (node.type === 'MemberExpression') {
        const property = node.property as Record<string, unknown> | undefined;
        if (property?.type === 'Identifier' && typeof property.name === 'string') keys.add(property.name);
      } else if (node.type === 'Property' || node.type === 'PropertyDefinition' || node.type === 'MethodDefinition') {
        const key = node.key as Record<string, unknown> | undefined;
        if (key?.type === 'Identifier' && typeof key.name === 'string') keys.add(key.name);
        else if (key?.type === 'Literal' && typeof key.value === 'string') keys.add(key.value);
      }
    }
    forEachChild(node, walk);
  };
  walk(parsed.program as unknown as Record<string, unknown>);
  return [...keys].sort();
}

export function measureKeyExposure(
  source = HOT_SOURCE,
  seed = 1,
): { keys: string[]; exposed: string[] } {
  const code = obfuscate(source, {
    mode: 'full',
    preset: 'balanced',
    seed,
    packaging: 'literal',
  }).code;
  const keys = collectStaticPropertyKeys(source);
  return { keys, exposed: keys.filter((key) => code.includes(JSON.stringify(key))) };
}

export function measureSelectiveStubSize(
  source = SELECTIVE_STUB_FIXTURE,
  seed = 1,
): { code: string; size: SizeMetrics } {
  const code = obfuscate(source, { preset: 'balanced', seed }).code;
  return { code, size: measureCodeSize(code) };
}

export function measureSynthesisLatency(
  prepared: PreparedModule,
  seeds: readonly number[],
): { p50: number; p95: number; samples: readonly number[] } {
  const samples = seeds.map((seed) => {
    const start = performance.now();
    synthesizeFromIR(prepared, { preset: 'balanced', seed });
    return performance.now() - start;
  });
  return { p50: percentile(samples, 50), p95: percentile(samples, 95), samples };
}

export interface PresetVmRow {
  preset: 'fast' | 'balanced' | 'hardened';
  kernel: string;
  medianMs: number;
  nsPerOp: number;
  instructions: number;
  checksum: number;
}

export interface PresetVmOptions {
  rounds?: number;
  /** Loop iterations for `k-int-hash` and array length for `k-array-scan`. */
  iterations?: number;
}

/** Runs the preset bytecode in-process, counting VM instructions for ns/op. */
export function measurePresetVm(
  preset: 'fast' | 'balanced' | 'hardened',
  seed = 1,
  options: PresetVmOptions = {},
): PresetVmRow[] {
  const rounds = options.rounds ?? 11;
  const iterations = options.iterations ?? 100_000;
  const profile = mesh.resolveMeshProfile(preset);
  const chaosPlans = runtime.buildChaosPlans(
    seed,
    profile.chaos.engines.map((name) => runtime.chaosEngineIdFor(name)),
  );
  const program = compilePresetProgram(HOT_SOURCE, preset, seed, { profile, chaosPlans });
  const hopOptions = profile.asyncMeshHopping
    ? {
        asyncHops: {
          budget: profile.asyncHopBudget,
          seed,
          ...(profile.allowPreludeHop ? { allowPrelude: true } : {}),
        },
      }
    : {};
  const fiberOptions = profile.fiberInterleaving
    ? { fiber: { budget: profile.fiberSliceBudget, ratio: profile.decoyRatio, seed } }
    : {};
  const tamperOptions =
    profile.tamperResponse === 'passive' ? {} : { tamper: profile.tamperResponse };
  const computeId = 1;
  const scanId = 2;
  const data = createArrayScanInput(iterations);
  const kernels = [
    {
      kernel: 'k-int-hash',
      id: computeId,
      args: [iterations, 0x811c9dc5] as unknown[],
      objects: [] as unknown[],
    },
    { kernel: 'k-array-scan', id: scanId, args: [data] as unknown[], objects: [] as unknown[] },
  ];

  const rows: PresetVmRow[] = [];
  for (const kernel of kernels) {
    const counters = new Uint32Array(256);
    const run = (withCounters: boolean) => () =>
      runtime.runVm(program, kernel.id, kernel.args, {
        objects: kernel.objects,
        chaosPlans,
        ...hopOptions,
        ...fiberOptions,
        ...tamperOptions,
        ...(withCounters ? { counters } : {}),
      });
    const timingRun = run(false);
    for (let i = 0; i < 5; i++) timingRun();
    const samples: number[] = [];
    for (let i = 0; i < rounds; i++) {
      const start = performance.now();
      timingRun();
      samples.push(performance.now() - start);
    }
    const medianMs = percentile(samples, 50);
    const checksum = run(true)() as number;
    const instructions = runtime.totalInstructions(counters);
    rows.push({
      preset,
      kernel: kernel.kernel,
      medianMs,
      nsPerOp: instructions === 0 ? 0 : (medianMs * 1_000_000) / instructions,
      instructions,
      checksum,
    });
  }
  return rows;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
