import {
  buildBlindedStringTable,
  decodeStringBytes,
  maskedStringBytes,
  type StringBlindingMode,
} from '../pack/blind.js';
import { xorStream } from '../pack/cipher.js';
import { digestMix } from './integrity.js';
import type {
  EpochState,
  Frame,
  PerCallPolicy,
  PerCallStats,
  VmProgram,
} from './types.js';

/**
 * Per-call string decoding (`M4.4`, `ADR-0008` `D34`/`D35`).
 *
 * Blinded constants stay as masked byte records in the program. The first
 * access in a call decodes into a frame-local LUT sized for the active node;
 * the LUT is zeroed on node switch, frame exit and epoch refCount 0.
 */

/** A string constant that has not been decoded yet. */
export interface BlindedConstant {
  readonly __vmifyBlind: 1;
  /** Bytes still masked with the static per-string seed. */
  readonly bytes: Uint8Array;
  readonly maskSeed: number;
  readonly mode: StringBlindingMode;
}

export function isBlindedConstant(value: unknown): value is BlindedConstant {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { readonly __vmifyBlind?: unknown }).__vmifyBlind === 1
  );
}

export function blindConstant(
  value: string,
  maskSeed: number,
  mode: StringBlindingMode,
): BlindedConstant {
  return {
    __vmifyBlind: 1,
    bytes: maskedStringBytes(value, maskSeed, mode),
    maskSeed,
    mode,
  };
}

export function revealConstant(record: BlindedConstant): string {
  return decodeStringBytes(xorStream(record.bytes, record.maskSeed), record.mode);
}

/**
 * Replaces string constants with masked records using the exact interning
 * order as `buildBlindedStringTable`. `runVm` needs this; emitted runtimes do
 * the same conversion while unpacking.
 */
export function blindProgramConstants(
  program: VmProgram,
  seed: number,
  mode: StringBlindingMode,
): VmProgram {
  const table = buildBlindedStringTable(program, seed >>> 0);
  const blind = (value: unknown): unknown => {
    if (typeof value !== 'string') return value;
    const entry = table.get(value);
    return entry === undefined ? value : blindConstant(value, entry.maskSeed, mode);
  };
  return {
    ...program,
    functions: program.functions.map((fn) => {
      if (fn.nodes === undefined || fn.nodes.length === 0) {
        return { ...fn, consts: fn.consts.map(blind) };
      }
      const nodes = fn.nodes.map((node) => ({ ...node, consts: node.consts.map(blind) }));
      return {
        ...fn,
        code: nodes[0]!.code,
        consts: nodes[0]!.consts,
        nodes,
      };
    }),
  };
}

export function createEpochState(stats?: PerCallStats): EpochState {
  return {
    id: 0,
    refCount: 0,
    seq: 0,
    luts: new Set(),
    ...(stats === undefined ? {} : { stats }),
  };
}

/** Registers a frame in the current epoch and assigns its per-call key. */
export function beginPerCallFrame(
  epoch: EpochState,
  policy: PerCallPolicy,
  frame: Frame,
  fnId: number,
): void {
  if (epoch.refCount === 0) {
    epoch.id = (epoch.id + 1) >>> 0;
    epoch.seq = 0;
    epoch.luts.clear();
  }
  epoch.refCount++;
  frame.epoch = epoch;
  frame.perCallKey = digestMix(
    digestMix(digestMix(policy.epochKey >>> 0, epoch.id), fnId),
    epoch.seq++,
  );
  if (epoch.stats !== undefined) {
    epoch.stats.calls++;
    epoch.stats.refCount = epoch.refCount;
    epoch.stats.activeLuts = epoch.luts.size;
  }
}

/** Drops the active node's plaintext cache, if any. */
export function dropPerCallLut(frame: Frame): void {
  const lut = frame.perCallLut;
  if (lut === undefined) return;
  lut.fill(0);
  const epoch = frame.epoch;
  epoch?.luts.delete(lut);
  frame.perCallLut = undefined;
  frame.perCallLutNode = undefined;
  if (epoch?.stats !== undefined) epoch.stats.activeLuts = epoch.luts.size;
}

/** Releases a frame's LUT and its epoch reference. */
export function releaseFramePerCall(frame: Frame): void {
  dropPerCallLut(frame);
  const epoch = frame.epoch;
  if (epoch === undefined) return;
  frame.epoch = undefined;
  epoch.refCount--;
  if (epoch.stats !== undefined) epoch.stats.refCount = epoch.refCount;
  if (epoch.refCount > 0) return;
  for (const lut of epoch.luts) lut.fill(0);
  epoch.luts.clear();
  if (epoch.stats !== undefined) {
    epoch.stats.activeLuts = 0;
    epoch.stats.refCount = 0;
    epoch.stats.wipes++;
  }
}

/**
 * Reads a constant through the frame's per-call LUT. Non-blinded values pass
 * through untouched, so numbers and objects pay only the record check.
 */
export function readPerCallConstant(frame: Frame, index: number): unknown {
  const value = frame.consts[index];
  if (!isBlindedConstant(value)) return value;
  let lut = frame.perCallLut;
  if (lut === undefined || frame.perCallLutNode !== frame.nodeIndex) {
    dropPerCallLut(frame);
    lut = new Array<unknown>(frame.consts.length).fill(undefined);
    frame.perCallLut = lut;
    frame.perCallLutNode = frame.nodeIndex;
    frame.epoch?.luts.add(lut);
    if (frame.epoch?.stats !== undefined) {
      frame.epoch.stats.activeLuts = frame.epoch.luts.size;
    }
  }
  const cached = lut[index];
  if (cached !== undefined) return cached;
  const text = revealConstant(value);
  lut[index] = text;
  const stats = frame.epoch?.stats;
  if (stats !== undefined) {
    stats.decodes++;
    stats.bytes += value.bytes.length + text.length * 2;
  }
  return text;
}
