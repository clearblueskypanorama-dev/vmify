import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runRedTeam, type RedTeamReport } from '../src/redteam/harness.js';

/**
 * `V2-8g` Red-Team gate (`docs/vmify_v2_anti_ai_hardening_design_final.md` §14.2).
 *
 * The committed report carries the 256-sample numbers; this suite re-runs the
 * deterministic probes with a smaller sample so CI stays fast and fails if a
 * defence mechanism stops showing up.
 */

const SAMPLES = 16;

describe('V2-8g Red-Team harness', () => {
  it(
    'keeps static, dynamic and tamper probes above their floors',
    async () => {
      const report = await runRedTeam({ samples: SAMPLES, deobfuscate: false });

      expect(report.summary.targets).toBe(4);
      expect(report.summary.correct).toBe(4);
      expect(report.summary.ok).toBe(true);
      expect(report.budget.ok).toBe(true);

      expect(report.summary.staticFailureRate).toBeGreaterThanOrEqual(0.5);
      expect(report.summary.dynamicMismatchRate).toBeGreaterThan(0);
      expect(report.summary.constantTamperRate).toBeGreaterThanOrEqual(0.4);

      for (const target of report.targets) {
        expect(target.correct, target.id).toBe(true);
        expect(target.static.failureRate, target.id).toBeGreaterThanOrEqual(0.4);
        expect(target.dynamic.aligned, target.id).toBe(true);
        expect(target.dynamic.mismatches, target.id).toBeGreaterThan(0);
        expect(target.tamper.constants.constants, target.id).toBeGreaterThan(0);
        expect(
          target.tamper.constants.correct +
            target.tamper.constants.silentWrong +
            target.tamper.constants.errors,
          target.id,
        ).toBe(target.tamper.constants.samples);
        expect(
          target.tamper.packed.correct +
            target.tamper.packed.silentWrong +
            target.tamper.packed.errors,
          target.id,
        ).toBe(target.tamper.packed.samples);
      }
    },
    120_000,
  );

  it('commits a report that matches the harness schema', () => {
    const path = fileURLToPath(new URL('../../../reports/v2-8g-redteam.json', import.meta.url));
    const report = JSON.parse(readFileSync(path, 'utf8')) as RedTeamReport;

    expect(report.preset).toBe('hardened');
    expect(report.targets).toHaveLength(4);
    expect(report.summary.ok).toBe(true);
    expect(report.summary.staticFailureRate).toBeGreaterThanOrEqual(0.5);
    expect(report.summary.constantTamperRate).toBeGreaterThanOrEqual(0.4);
    expect(report.deobfuscator?.name).toBe('webcrack');
    for (const target of report.targets) {
      expect(target.correct, target.id).toBe(true);
      expect(target.bundle.minGzipBytes, target.id).toBeLessThanOrEqual(
        report.budget.hardenedSizeCapBytes,
      );
    }
  });
});
