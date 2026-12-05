import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRedTeam } from './redteam/harness.js';

/**
 * Regenerates the `V2-8g` Red-Team report.
 *
 * The script is intentionally outside CI: the deobfuscator pass is heavier than
 * the committed gate test, which exercises the deterministic probes only.
 */

const reportsDir = fileURLToPath(new URL('../../../reports', import.meta.url));
const report = await runRedTeam({ deobfuscate: true });
mkdirSync(reportsDir, { recursive: true });
writeFileSync(
  join(reportsDir, 'v2-8g-redteam.json'),
  `${JSON.stringify(report, null, 2)}\n`,
  'utf8',
);

console.log(
  `reports/v2-8g-redteam.json: ${report.summary.ok ? 'ok' : 'fail'} ` +
    `(static ${(report.summary.staticFailureRate * 100).toFixed(1)}% miss, ` +
    `dynamic ${(report.summary.dynamicMismatchRate * 100).toFixed(1)}% mismatch, ` +
    `packed ${(report.summary.packedTamperRate * 100).toFixed(1)}% silent wrong, ` +
    `constants ${(report.summary.constantTamperRate * 100).toFixed(1)}% silent wrong)`,
);
