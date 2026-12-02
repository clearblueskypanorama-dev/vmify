#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { obfuscate, type CompileMode, type ObfuscatePreset } from '@vmify/core';

function printUsage(): void {
  console.log(
    'Usage: vmify <input.js> [-o <output.js>] [--preset fast|balanced|hardened] [--mode selective|full] [--seed <value>]',
  );
}

export function runCli(argv: string[]): number {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    printUsage();
    return 0;
  }

  let inputPath: string | undefined;
  let outputPath: string | undefined;
  let preset: ObfuscatePreset = 'balanced';
  let mode: CompileMode = 'selective';
  let seed: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-o' || arg === '--out') {
      outputPath = argv[++i];
    } else if (arg === '--preset') {
      const value = argv[++i];
      if (value !== 'fast' && value !== 'balanced' && value !== 'hardened') {
        console.error(`Invalid preset: ${String(value)}`);
        return 1;
      }
      preset = value;
    } else if (arg === '--mode') {
      const value = argv[++i];
      if (value !== 'selective' && value !== 'full') {
        console.error(`Invalid mode: ${String(value)}`);
        return 1;
      }
      mode = value;
    } else if (arg === '--seed') {
      seed = argv[++i];
    } else if (arg && !arg.startsWith('-')) {
      inputPath = arg;
    }
  }

  if (!inputPath) {
    console.error('Error: missing input file path.');
    printUsage();
    return 1;
  }

  const source = readFileSync(inputPath, 'utf8');
  const result = obfuscate(source, {
    preset,
    mode,
    ...(seed !== undefined ? { seed } : {}),
  });

  if (outputPath) {
    writeFileSync(outputPath, result.code, 'utf8');
  } else {
    process.stdout.write(result.code);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runCli(process.argv.slice(2));
}
