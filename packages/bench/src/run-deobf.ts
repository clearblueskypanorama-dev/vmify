import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { obfuscate } from '@vmify/core';
import { webcrack } from 'webcrack';
import { HOT_SOURCE } from './preset-gate.js';

/**
 * Isolated Tier 1 deobfuscation regression report (`D31`).
 *
 * This script is intentionally outside CI: installing/running the deobfuscator
 * is heavier than the core suite. It records whether the hardened bundle gives
 * back original business names, strings or control flow.
 */

const source = obfuscate(HOT_SOURCE, { preset: 'hardened', mode: 'full', seed: 1 }).code;
const result = await webcrack(source, {
  jsx: false,
  unpack: true,
  deobfuscate: true,
  unminify: true,
});
const require = createRequire(import.meta.url);
const version = (
  JSON.parse(
    readFileSync(join(dirname(require.resolve('webcrack')), '..', 'package.json'), 'utf8'),
  ) as { version: string }
).version;
const recoveredNames = ['compute', 'scan'].filter((name) =>
  new RegExp(`\\b${name}\\b`).test(result.code),
);
const markers = ['__vmify_hot', 'console'].filter((marker) => result.code.includes(marker));

const report = {
  measuredAt: new Date().toISOString().slice(0, 10),
  preset: 'hardened',
  seed: 1,
  tools: [{ name: 'webcrack', version }],
  sourceBytes: source.length,
  outputBytes: result.code.length,
  recoveredNames,
  markers,
  status: recoveredNames.length === 0 && markers.length === 0 ? 'no-leak' : 'leak',
};
mkdirSync('reports', { recursive: true });
writeFileSync('reports/m33-deobf.json', `${JSON.stringify(report, null, 2)}\n`, 'utf8');
console.log(JSON.stringify(report, null, 2));
