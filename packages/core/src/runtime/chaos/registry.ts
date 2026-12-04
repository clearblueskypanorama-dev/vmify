import type {
  ChaosEngineId,
  ChaosEngineName,
  HijackedEdgeOp,
  SlotFile,
} from '../types.js';
import {
  emitBraidArm,
  emitCombinatorSpineArm,
  emitCombinatorSpinePrelude,
  emitMapQueueArm,
  emitMapQueuePrelude,
  emitPingPongArm,
} from '../codegen/chaos-arms.js';
import { emitInvertibleDagArm } from '../codegen/invertible.js';
import { createInvertiblePlan, runInvertibleDag } from './invertible.js';
import {
  CHAOS_MAX_SLOTS,
  chaosEngineSupported,
  runChaosEngine,
  synthesizeChaosHopOrder,
  type ChaosRunResult,
  type ChaosSynthesis,
} from './index.js';

/**
 * Built-in chaos engine registry (`docs/IR.md` §4.16, `D26`).
 *
 * Engine ids, names, capabilities and fallback links live here so the planner,
 * `validateProgram` and the emitter all read one table. Algorithms stay in
 * `chaos/index.ts`; adding a static engine is one registration line, while a
 * synthesized engine also supplies `createBuildPlan`/`emitArm`.
 */

export interface ChaosEngineCapabilities {
  readonly maxSlots: number;
  readonly allowFirstHop: boolean;
  readonly allowMultiHop: boolean;
  /** Per-seed emitted JS AST varies (synthesized engines). */
  readonly polymorphicEmit: boolean;
  /** Supports `HijackedEdgeOp` and `Int32` value-domain re-encoding. */
  readonly supportsEntanglement: boolean;
}

export interface ChaosSynthesisInput {
  readonly seed: number;
  readonly slotCount: number;
  /** Source→target slot order (`out[w] = in[perm[w]]`). */
  readonly perm: readonly number[];
  readonly targetOut32: number;
  readonly salt: number;
  /** Build-time plan (`InvertibleDag`); `undefined` for static engines. */
  readonly plan?: unknown;
  readonly hijackedOps?: readonly HijackedEdgeOp[];
}

export type ChaosSynthesisResult = ChaosSynthesis;

export interface ChaosEmitContext {
  readonly seed: number;
  readonly plan?: unknown;
}

export interface ChaosEnginePlugin {
  readonly id: ChaosEngineId;
  readonly name: ChaosEngineName;
  readonly capabilities: ChaosEngineCapabilities;
  /** Next engine on the acyclic fallback chain, or `undefined` at the tail. */
  readonly fallbackTo?: ChaosEngineId;

  createBuildPlan?(buildSeed: number): unknown;
  supports(slotCount: number): boolean;
  synthesize(input: ChaosSynthesisInput): ChaosSynthesisResult | null;
  run(slots: SlotFile, s0: number, prog: Uint8Array, plan?: unknown): ChaosRunResult;
  emitPrelude?(ctx: ChaosEmitContext): readonly string[];
  /** `_ch` branch body; the caller adds the `if (en === id)` wrapper. */
  emitArm(ctx: ChaosEmitContext): readonly string[];
}

const REGISTRY = new Map<ChaosEngineId, ChaosEnginePlugin>();

export function registerChaosEngine(plugin: ChaosEnginePlugin): void {
  if (REGISTRY.has(plugin.id)) {
    throw new Error(`chaos engine ${String(plugin.id)} is already registered`);
  }
  REGISTRY.set(plugin.id, plugin);
}

export function chaosEngineFor(id: number): ChaosEnginePlugin | undefined {
  return REGISTRY.get(id as ChaosEngineId);
}

export function nextChaosEngine(id: ChaosEngineId): ChaosEngineId | undefined {
  return REGISTRY.get(id)?.fallbackTo;
}

export function hasChaosEngine(id: number): id is ChaosEngineId {
  return REGISTRY.has(id as ChaosEngineId);
}

export function chaosEngines(): readonly ChaosEnginePlugin[] {
  return [...REGISTRY.values()].sort((left, right) => left.id - right.id);
}

export function chaosEngineByName(name: string): ChaosEnginePlugin | undefined {
  return chaosEngines().find((plugin) => plugin.name === name);
}

export function chaosEngineIdFor(name: string): ChaosEngineId {
  const plugin = chaosEngineByName(name);
  if (plugin === undefined) {
    throw new RangeError(`chaos engine "${name}" is not registered`);
  }
  return plugin.id;
}

interface StaticEngineSpec {
  readonly id: ChaosEngineId;
  readonly name: ChaosEngineName;
  readonly allowFirstHop: boolean;
  readonly allowMultiHop: boolean;
  readonly fallbackTo?: ChaosEngineId;
  readonly emitPrelude?: (ctx: ChaosEmitContext) => readonly string[];
  readonly emitArm: (ctx: ChaosEmitContext) => readonly string[];
}

function staticEngine(spec: StaticEngineSpec): ChaosEnginePlugin {
  return {
    id: spec.id,
    name: spec.name,
    capabilities: {
      maxSlots: CHAOS_MAX_SLOTS[spec.id],
      allowFirstHop: spec.allowFirstHop,
      allowMultiHop: spec.allowMultiHop,
      polymorphicEmit: false,
      supportsEntanglement: false,
    },
    ...(spec.fallbackTo !== undefined ? { fallbackTo: spec.fallbackTo } : {}),
    supports: (slotCount) => chaosEngineSupported(spec.id, slotCount),
    synthesize: (input) =>
      synthesizeChaosHopOrder(
        spec.id,
        input.slotCount,
        input.perm,
        input.targetOut32,
        input.salt,
        input.seed,
      ),
    run: (slots, s0, prog) => runChaosEngine(spec.id, slots, s0, prog),
    ...(spec.emitPrelude !== undefined ? { emitPrelude: spec.emitPrelude } : {}),
    emitArm: spec.emitArm,
  };
}

for (const plugin of [
  staticEngine({
    id: 0,
    name: 'braid',
    allowFirstHop: true,
    allowMultiHop: true,
    fallbackTo: 1,
    emitArm: emitBraidArm,
  }),
  staticEngine({
    id: 1,
    name: 'map-queue',
    allowFirstHop: true,
    allowMultiHop: true,
    emitPrelude: emitMapQueuePrelude,
    emitArm: emitMapQueueArm,
  }),
  staticEngine({
    id: 2,
    name: 'gen-ping-pong',
    allowFirstHop: false,
    allowMultiHop: true,
    fallbackTo: 0,
    emitArm: emitPingPongArm,
  }),
  staticEngine({
    id: 3,
    name: 'combinator-spine',
    allowFirstHop: true,
    allowMultiHop: true,
    fallbackTo: 0,
    emitPrelude: emitCombinatorSpinePrelude,
    emitArm: emitCombinatorSpineArm,
  }),
]) {
  registerChaosEngine(plugin);
}

registerChaosEngine({
  id: 4,
  name: 'invertible-dag',
  capabilities: {
    maxSlots: CHAOS_MAX_SLOTS[4],
    allowFirstHop: true,
    allowMultiHop: true,
    polymorphicEmit: true,
    supportsEntanglement: true,
  },
  fallbackTo: 0,
  createBuildPlan: (buildSeed) => createInvertiblePlan(buildSeed),
  supports: (slotCount) => chaosEngineSupported(4, slotCount),
  synthesize: (input) =>
    synthesizeChaosHopOrder(
      4,
      input.slotCount,
      input.perm,
      input.targetOut32,
      input.salt,
      input.seed,
      input.plan,
      input.hijackedOps,
    ),
  run: (slots, s0, prog, plan) => runInvertibleDag(slots, s0, prog, plan),
  emitArm: emitInvertibleDagArm,
});
