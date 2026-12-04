import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildM4Gates, buildM4PerCall } from './m4-gates.js';

/**
 * Regenerates the `G-4` commit reports (`M4.6`).
 *
 * Wall-clock numbers are informational and excluded from CI; the structural
 * `ok` flags, sizes, decoy caps, CSP scans and per-call cleanup are checked here
 * and cause a non-zero exit when they fail.
 */

const reportsDir = fileURLToPath(new URL('../../../reports', import.meta.url));
const gates = await buildM4Gates();
const perCall = await buildM4PerCall();

mkdirSync(reportsDir, { recursive: true });
writeFileSync(join(reportsDir, 'm4-gates.json'), `${JSON.stringify(gates, null, 2)}\n`, 'utf8');
writeFileSync(
  join(reportsDir, 'm4-percall.json'),
  `${JSON.stringify(perCall, null, 2)}\n`,
  'utf8',
);

console.log(`reports/m4-gates.json: ${gates.summary.ok ? 'ok' : gates.summary.failures.join(', ')}`);
console.log(
  `reports/m4-percall.json: ${perCall.summary.ok ? 'ok' : perCall.summary.failures.join(', ')}`,
);

if (!gates.summary.ok || !perCall.summary.ok) {
  process.exitCode = 1;
}
