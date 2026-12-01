import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { parseSync, type ParseResult } from 'oxc-parser';

export interface OxcScopeSpikeReport {
  parseResultKeys: string[];
  hasScopeOrSymbolMetadata: boolean;
  identifierKeys: string[];
  directiveSupported: boolean;
  detectedDirectives: string[];
  semanticErrorsWithFlagFalse: number;
  semanticErrorsWithFlagTrue: {
    duplicateLet: string[];
    constWithoutInit: string[];
    tdzAccessStaticError: string[];
  };
  staticExportsCount: number;
  parseTimeMsFor10KB: number;
  conclusion: 'CUSTOM_SCOPE_PASS_REQUIRED' | 'NATIVE_SCOPE_PROVIDED';
}

const SAMPLE_COMPLEX_JS = `
"use strict";
export let exportedCounter = 0;

export function outer(x, y = 1) {
  "use vmify";
  let a = x + y;
  const fns = [];
  for (let i = 0; i < 3; i++) {
    fns.push(() => {
      exportedCounter += a + i;
      return i;
    });
  }
  {
    let a = 99;
    if (new.target) {
      return arguments[0] + a;
    }
  }
  return fns;
}
`;

function collectObjectKeysDeep(node: unknown, targetTypes: Set<string>, out: Map<string, Set<string>>): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectObjectKeysDeep(item, targetTypes, out);
    return;
  }
  const rec = node as Record<string, unknown>;
  if (typeof rec.type === 'string' && targetTypes.has(rec.type)) {
    let set = out.get(rec.type);
    if (!set) {
      set = new Set<string>();
      out.set(rec.type, set);
    }
    for (const key of Object.keys(rec)) {
      set.add(key);
    }
  }
  for (const val of Object.values(rec)) {
    collectObjectKeysDeep(val, targetTypes, out);
  }
}

export function runOxcScopeSpike(): OxcScopeSpikeReport {
  const parsed: ParseResult = parseSync('sample.mjs', SAMPLE_COMPLEX_JS, {
    sourceType: 'module',
    preserveParens: false,
    showSemanticErrors: true,
  });

  const proto = Object.getPrototypeOf(parsed) as object | null;
  const protoKeys =
    proto && proto !== Object.prototype
      ? Object.getOwnPropertyNames(proto).filter((k) => k !== 'constructor')
      : [];
  const ownKeys = Object.keys(parsed);
  const parseResultKeys = [...new Set([...ownKeys, ...protoKeys])].sort();

  const inspectedTypes = new Set([
    'Program',
    'Identifier',
    'VariableDeclarator',
    'FunctionDeclaration',
    'BlockStatement',
    'ExpressionStatement',
  ]);
  const keyMap = new Map<string, Set<string>>();
  collectObjectKeysDeep(parsed.program, inspectedTypes, keyMap);

  const identifierKeys = [...(keyMap.get('Identifier') ?? [])].sort();
  const allAstKeys = new Set<string>();
  for (const s of keyMap.values()) {
    for (const k of s) allAstKeys.add(k);
  }

  const scopeLikeKeys = ['scope', 'scopeId', 'scopes', 'symbol', 'symbolId', 'symbols', 'referenceId', 'bindings'];
  const hasScopeOrSymbolMetadata =
    scopeLikeKeys.some((k) => parseResultKeys.includes(k) || allAstKeys.has(k));

  // Verify directive detection ("use strict", "use vmify")
  const detectedDirectives: string[] = [];
  function scanDirectives(node: unknown): void {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) scanDirectives(item);
      return;
    }
    const rec = node as Record<string, unknown>;
    if (rec.type === 'ExpressionStatement' && typeof rec.directive === 'string') {
      detectedDirectives.push(rec.directive);
    }
    for (const val of Object.values(rec)) scanDirectives(val);
  }
  scanDirectives(parsed.program);

  // Verify showSemanticErrors behavior on scope/TDZ cases
  const dupLetCode = `let x = 1; let x = 2;`;
  const noFlagRes = parseSync('dup.js', dupLetCode, {
    sourceType: 'script',
    showSemanticErrors: false,
  });
  const dupLetRes = parseSync('dup.js', dupLetCode, {
    sourceType: 'script',
    showSemanticErrors: true,
  });
  const constNoInitRes = parseSync('const.js', `const a;`, {
    sourceType: 'script',
    showSemanticErrors: true,
  });
  // Runtime TDZ access (valid syntax, runtime ReferenceError)
  const tdzAccessRes = parseSync('tdz.js', `function f() { console.log(x); let x = 1; }`, {
    sourceType: 'script',
    showSemanticErrors: true,
  });

  // Quick parse throughput check (~10KB JS)
  const repeated = SAMPLE_COMPLEX_JS.repeat(25);
  const start = performance.now();
  parseSync('bench10k.mjs', repeated, { sourceType: 'module', preserveParens: false });
  const parseTimeMsFor10KB = performance.now() - start;

  return {
    parseResultKeys,
    hasScopeOrSymbolMetadata,
    identifierKeys,
    directiveSupported:
      detectedDirectives.includes('use strict') && detectedDirectives.includes('use vmify'),
    detectedDirectives,
    semanticErrorsWithFlagFalse: noFlagRes.errors.length,
    semanticErrorsWithFlagTrue: {
      duplicateLet: dupLetRes.errors.map((e) => e.message),
      constWithoutInit: constNoInitRes.errors.map((e) => e.message),
      tdzAccessStaticError: tdzAccessRes.errors.map((e) => e.message),
    },
    staticExportsCount: parsed.module.staticExports.length,
    parseTimeMsFor10KB,
    conclusion: hasScopeOrSymbolMetadata
      ? 'NATIVE_SCOPE_PROVIDED'
      : 'CUSTOM_SCOPE_PASS_REQUIRED',
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = runOxcScopeSpike();
  console.log('=== Phase 0 N-12 Spike: oxc-parser Scope/TDZ/Binding Capability ===');
  console.log(JSON.stringify(report, null, 2));
}
