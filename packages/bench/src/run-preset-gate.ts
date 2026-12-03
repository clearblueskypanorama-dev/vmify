import { prepareIR } from '@vmify/core';
import {
  HOT_SOURCE,
  KEY_EXPOSURE_FIXTURE,
  SELECTIVE_STUB_FIXTURE,
  assertSameSeedDeterminism,
  measureKeyExposure,
  measurePresetVm,
  measureSelectiveStubSize,
  measureSynthesisLatency,
  measureTwoSeedHamming,
} from './preset-gate.js';

/**
 * `bench:preset [<preset>[:<kernel>[:<seed>]]]`
 *
 * Threshold numbers must come from a dedicated process per configuration:
 * mixing slot/mesh variants in one process makes every slot access polymorphic
 * and inflates ns/op (BENCH_GATES.md §3.4).
 */
const spec = process.argv[2];
if (spec !== undefined) {
  const [preset = 'balanced', kernel = 'all', seedText = '1'] = spec.split(':');
  const rows = measurePresetVm(preset as 'fast' | 'balanced' | 'hardened', Number(seedText), {
    rounds: 21,
  });
  const selected = kernel === 'all' ? rows : rows.filter((row) => row.kernel === kernel);
  console.log(JSON.stringify(selected, null, 2));
} else {
  const prepared = prepareIR(SELECTIVE_STUB_FIXTURE);
  measureSynthesisLatency(
    prepared,
    Array.from({ length: 20 }, (_, index) => index + 100),
  );
  const latency = measureSynthesisLatency(
    prepared,
    Array.from({ length: 20 }, (_, index) => index + 1),
  );
  const determinism = assertSameSeedDeterminism();

  console.log(
    JSON.stringify(
      {
        node: process.version,
        hamming: {
          balanced: measureTwoSeedHamming(HOT_SOURCE, 'balanced'),
          hardened: measureTwoSeedHamming(HOT_SOURCE, 'hardened'),
        },
        keyExposure: {
          hot: measureKeyExposure(HOT_SOURCE),
          structured: measureKeyExposure(KEY_EXPOSURE_FIXTURE),
        },
        selectiveStub: measureSelectiveStubSize().size,
        synthesisLatency: { p50: latency.p50, p95: latency.p95 },
        determinism: {
          repeatedSeed: true,
          jsonRoundTrip: determinism.code === determinism.roundTripCode,
        },
        // Indicative only; run one preset per process for threshold numbers.
        presetVm: (['fast', 'balanced', 'hardened'] as const).map((preset) =>
          measurePresetVm(preset, 1, { rounds: 11 }),
        ),
      },
      null,
      2,
    ),
  );
}
