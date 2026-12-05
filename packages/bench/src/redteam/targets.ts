import { lowerProgram, runOracle, type ModuleIR } from '@vmify/core';
import { parseSync } from 'oxc-parser';

/**
 * `V2-8g` Red-Team corpus (`docs/vmify_v2_anti_ai_hardening_design_final.md` §13.2).
 *
 * Four small programs represent the shapes an automated deobfuscator probes:
 * a licence validator, a custom hash, a workflow state machine and a
 * branch-heavy FSM. Every target is pure and deterministic so the oracle can
 * supply the expected result without a second implementation.
 */

export interface StaticToken {
  readonly label: string;
  /** The bundle may preserve any one spelling (hex or decimal for numbers). */
  readonly variants: readonly string[];
}

export interface RedTeamTarget {
  readonly id: string;
  readonly source: string;
  /** Function id in the lowered module; the first declared function is `1`. */
  readonly entry: number;
  readonly args: readonly (string | number)[];
  readonly tokens: readonly StaticToken[];
}

export const LICENSE_TARGET: RedTeamTarget = {
  id: 'license-key',
  entry: 1,
  args: ['VMIF-2C9A-77F1-BE04', 341222878],
  tokens: [
    { label: 'validateLicense', variants: ['validateLicense'] },
    { label: 'ENTITLEMENT-KEY', variants: ['ENTITLEMENT-KEY'] },
    { label: '0x811c9dc5', variants: ['0x811c9dc5', String(0x811c9dc5)] },
    { label: '0x01000193', variants: ['0x01000193', String(0x01000193)] },
  ],
  source: `
function validateLicense(key, productId) {
  const label = "ENTITLEMENT-KEY";
  let h = 0x811c9dc5 | 0;
  for (let i = 0; i < key.length; i = (i + 1) | 0) {
    h = (h ^ key.charCodeAt(i)) | 0;
    h = Math.imul(h, 0x01000193);
    h = (h ^ (h >>> 13)) | 0;
  }
  let groups = 0;
  let ok = 1;
  for (let i = 0; i < key.length; i = (i + 1) | 0) {
    const code = key.charCodeAt(i);
    if (code === 45) {
      if (groups === 0) groups = i;
    } else if (code < 48 || code > 90) {
      ok = 0;
    }
  }
  const magic = (h ^ productId) | 0;
  if (magic === 0x5f3759df && groups > 0 && ok === 1 && label.length === 15) return 1;
  return 0;
}
`,
};

export const HASH_TARGET: RedTeamTarget = {
  id: 'custom-hash',
  entry: 1,
  args: ['vmify:red-team:hash:fixture:0001', 1500],
  tokens: [
    { label: 'fingerprint', variants: ['fingerprint'] },
    { label: 'fingerprint-v1', variants: ['fingerprint-v1'] },
    { label: '0x9e3779b9', variants: ['0x9e3779b9', String(0x9e3779b9)] },
    { label: '0x85ebca6b', variants: ['0x85ebca6b', String(0x85ebca6b)] },
    { label: '0xc2b2ae35', variants: ['0xc2b2ae35', String(0xc2b2ae35)] },
  ],
  source: `
function fingerprint(input, rounds) {
  const salt = "fingerprint-v1";
  let h = 0x9e3779b9 | 0;
  for (let i = 0; i < input.length; i = (i + 1) | 0) {
    h = (h ^ input.charCodeAt(i)) | 0;
    h = Math.imul(h, 0x85ebca6b);
    h = (h ^ (h >>> 15)) | 0;
  }
  for (let r = 0; r < rounds; r = (r + 1) | 0) {
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    h = (h ^ (h >>> 16)) | 0;
    h = (h + Math.imul(r, salt.length)) | 0;
  }
  return h >>> 0;
}
`,
};

export const STATE_MACHINE_TARGET: RedTeamTarget = {
  id: 'state-machine',
  entry: 1,
  args: ['AABBAABABBBAAABBABABAAABBBBAABABBAABABABBBAAAB', 0x2f6a1d],
  tokens: [
    { label: 'settleOrder', variants: ['settleOrder'] },
    { label: 'SETTLED', variants: ['SETTLED'] },
    { label: 'REFUNDED', variants: ['REFUNDED'] },
  ],
  source: `
function settleOrder(order, seed) {
  const settled = "SETTLED";
  const refunded = "REFUNDED";
  let state = 0;
  let acc = seed | 0;
  for (let i = 0; i < order.length; i = (i + 1) | 0) {
    const token = order.charCodeAt(i) & 7;
    if (state === 0) {
      if (token < 3) {
        acc = (acc + settled.length) | 0;
        state = 1;
      } else if (token < 6) {
        acc = (acc ^ 0x55aa) | 0;
        state = 2;
      } else {
        acc = (acc - refunded.length) | 0;
        state = 3;
      }
    } else if (state === 1) {
      if ((token & 1) === 0) {
        acc = ((acc << 3) ^ token) | 0;
        state = 2;
      } else {
        acc = (acc + (i & 255)) | 0;
        state = 0;
      }
    } else if (state === 2) {
      if (token === 0 || token === 7) {
        acc = (acc ^ (acc >>> 5)) | 0;
        state = 3;
      } else {
        acc = (acc + 31) | 0;
        state = 1;
      }
    } else {
      if (token > 4) {
        acc = (acc - 13) | 0;
        state = 0;
      } else {
        acc = (acc ^ ((i * 3) | 0)) | 0;
        state = 2;
      }
    }
  }
  return (acc ^ state) >>> 0;
}
`,
};

export const FSM_TARGET: RedTeamTarget = {
  id: 'branch-fsm',
  entry: 1,
  args: ['010011010111000101101001110100101011010010110', 0x13579bdf],
  tokens: [
    { label: 'transitionFsm', variants: ['transitionFsm'] },
    { label: 'ACCEPT', variants: ['ACCEPT'] },
    { label: 'REJECT', variants: ['REJECT'] },
    { label: '0x7fffffff', variants: ['0x7fffffff', String(0x7fffffff)] },
  ],
  source: `
function transitionFsm(events, initialSeed) {
  const accept = "ACCEPT";
  const reject = "REJECT";
  let state = 0;
  let acc = initialSeed | 0;
  for (let i = 0; i < events.length; i = (i + 1) | 0) {
    const bit = events.charCodeAt(i) & 1;
    if (state === 0) {
      state = bit === 1 ? 1 : 2;
      acc = (acc + (bit === 1 ? accept.length : reject.length)) | 0;
    } else if (state === 1) {
      state = bit === 1 ? 3 : 0;
      acc = (acc ^ (bit === 1 ? 0x33333333 : 0x0f0f0f0f)) | 0;
    } else if (state === 2) {
      state = bit === 1 ? 0 : 3;
      acc = (acc * 3 + bit + 0x7fffffff) | 0;
    } else {
      state = bit === 1 ? 2 : 1;
      acc = (acc ^ (acc >>> 11) ^ (i << 1)) | 0;
    }
  }
  return (acc ^ state) >>> 0;
}
`,
};

export const REDTEAM_TARGETS: readonly RedTeamTarget[] = [
  LICENSE_TARGET,
  HASH_TARGET,
  STATE_MACHINE_TARGET,
  FSM_TARGET,
];

export function lowerTarget(target: RedTeamTarget): ModuleIR {
  const parsed = parseSync(`${target.id}.mjs`, target.source, {
    sourceType: 'module',
    preserveParens: false,
  });
  if (parsed.errors.length > 0) {
    throw new SyntaxError(parsed.errors[0]?.message ?? `failed to parse ${target.id}`);
  }
  return lowerProgram(parsed.program, { sourceType: 'module' }).module;
}

export function expectedResult(target: RedTeamTarget, module = lowerTarget(target)): unknown {
  return runOracle(module, target.entry, [...target.args]);
}
