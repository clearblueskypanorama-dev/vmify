import { pack } from '@vmify/core';
import { parseSync } from 'oxc-parser';

/**
 * Static resistance metrics for `G-3` (`docs/BENCH_GATES.md` §3.6).
 *
 * AST similarity uses 3-node structural shingles; payload entropy is measured
 * on the packed bytes before base64.
 */

export interface AstSimilarity {
  overall: number;
  dispatcher: number;
}

interface SimilarityCounts {
  all: Map<string, number>;
  dispatcher: Map<string, number>;
}

export function measureAstSimilarity(leftCode: string, rightCode: string): AstSimilarity {
  const left = shingles(leftCode);
  const right = shingles(rightCode);
  return {
    overall: weightedJaccard(left.all, right.all),
    dispatcher: weightedJaccard(left.dispatcher, right.dispatcher),
  };
}

function shingles(code: string): SimilarityCounts {
  const parsed = parseSync('bundle.mjs', code);
  const counts: SimilarityCounts = { all: new Map(), dispatcher: new Map() };
  walk(parsed.program, null, false, counts);
  return counts;
}

function walk(
  node: unknown,
  parentType: string | null,
  dispatcher: boolean,
  counts: SimilarityCounts,
): void {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, parentType, dispatcher, counts);
    return;
  }
  const record = node as Record<string, unknown>;
  const type = record.type;
  if (typeof type !== 'string') return;
  const insideDispatcher =
    dispatcher || type === 'SwitchStatement' || type === 'SwitchCase';
  if (parentType !== null) {
    const key = `${parentType}|${type}|${tagOf(record)}`;
    bump(counts.all, key);
    if (insideDispatcher) bump(counts.dispatcher, key);
  }
  for (const [key, value] of Object.entries(record)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'range') continue;
    walk(value, type, insideDispatcher, counts);
  }
}

function tagOf(record: Record<string, unknown>): string {
  if (record.type === 'SwitchCase') {
    const test = record.test as { value?: unknown } | null | undefined;
    return `case:${String(test?.value ?? 'default')}`;
  }
  if (record.type === 'Literal') return `lit:${String(record.value)}`;
  for (const key of ['operator', 'kind', 'name']) {
    const value = record[key];
    if (typeof value === 'string' || typeof value === 'number') return String(value);
  }
  const property = record.property as { name?: unknown } | undefined;
  if (typeof property?.name === 'string') return `prop:${property.name}`;
  return '';
}

function bump(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function weightedJaccard(left: Map<string, number>, right: Map<string, number>): number {
  let intersection = 0;
  let union = 0;
  const keys = new Set([...left.keys(), ...right.keys()]);
  for (const key of keys) {
    const a = left.get(key) ?? 0;
    const b = right.get(key) ?? 0;
    intersection += Math.min(a, b);
    union += Math.max(a, b);
  }
  return union === 0 ? 0 : intersection / union;
}

/** Byte Shannon entropy of the packed payload (base64 removed). */
export function measurePayloadEntropy(program: Parameters<typeof pack.packProgram>[0], seed: number): number {
  const packed = pack.packProgram(program, { seed });
  const bytes = pack.base64Decode(packed.payload);
  if (bytes.length === 0) return 0;
  const counts = new Uint32Array(256);
  for (const byte of bytes) counts[byte]!++;
  let entropy = 0;
  for (const count of counts) {
    if (count === 0) continue;
    const p = count / bytes.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}
