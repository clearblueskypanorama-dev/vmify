import { mkdirSync, writeFileSync } from 'node:fs';
import { isa, mesh, obfuscate, runtime } from '@vmify/core';
import { compilePresetProgram, HOT_SOURCE } from './preset-gate.js';
import { measureAstSimilarity, measurePayloadEntropy } from './resistance.js';
import { measureStandalonePair, measureStandalonePreset } from './standalone.js';

const iterations = 1_000_000;
const balancedOn = measureStandalonePreset('balanced', 1, { rounds: 21, iterations });
const balancedOff = measureStandalonePreset('balanced', 1, {
  rounds: 21,
  iterations,
  profile: { dynamicSuperops: false },
});
const pair = measureStandalonePair('balanced', 1, { rounds: 11, iterations: 500_000 });
const hardened1 = obfuscate(HOT_SOURCE, { preset: 'hardened', mode: 'full', seed: 1 }).code;
const hardened2 = obfuscate(HOT_SOURCE, { preset: 'hardened', mode: 'full', seed: 2 }).code;
const ast = measureAstSimilarity(hardened1, hardened2);

const profile = mesh.resolveMeshProfile('hardened');
const program = compilePresetProgram(HOT_SOURCE, 'hardened', 1, {
  dynamicSuperops: profile.dynamicSuperops,
});
const maps = isa.buildEngineMaps(1);
const sealed = profile.seal
  ? runtime.sealProgramNodes(isa.remapProgramOpcodes(program, maps))
  : isa.remapProgramOpcodes(program, maps);
const entropy = measurePayloadEntropy(sealed, 1);

const countOn = new Uint32Array(256);
const countOff = new Uint32Array(256);
const balancedProgram = compilePresetProgram(HOT_SOURCE, 'balanced', 1, {
  dynamicSuperops: true,
});
const balancedOffProgram = compilePresetProgram(HOT_SOURCE, 'balanced', 1, {
  dynamicSuperops: false,
});
runtime.runVm(balancedProgram, 1, [20_000, 0x811c9dc5], { counters: countOn });
runtime.runVm(balancedOffProgram, 1, [20_000, 0x811c9dc5], { counters: countOff });
const countOnTotal = runtime.totalInstructions(countOn);
const countOffTotal = runtime.totalInstructions(countOff);
const instructions = {
  on: countOnTotal,
  off: countOffTotal,
  reduction: 1 - countOnTotal / countOffTotal,
};

const speedup: Record<string, number> = {};
for (const row of pair) speedup[row.kernel] = row.speedup;

const report = {
  measuredAt: new Date().toISOString().slice(0, 10),
  seed: 1,
  standalone: { balancedOn, balancedOff, speedup, pair },
  ast,
  entropy,
  instructions,
};
mkdirSync('reports', { recursive: true });
writeFileSync('reports/m33-gates.json', `${JSON.stringify(report, null, 2)}\n`, 'utf8');
console.log(JSON.stringify(report, null, 2));
