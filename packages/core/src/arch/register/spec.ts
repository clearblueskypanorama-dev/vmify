import {
  DYNAMIC_SUPEROP_BASE,
  MAX_DYNAMIC_SUPEROPS,
  dynamicSuperopSpec,
  type DynamicSuperopSpec,
} from '../../isa/dynamic-superops.js';
import {
  definitionOf,
  instructionSize,
  type OpDefinition,
  type OperandKind,
} from '../../isa/spec.js';

/**
 * Register architecture spec (`V2-3a`).
 *
 * The permanent opcodes stay in `isa/spec.ts`. This module adds the one place
 * that names the register-specific fused opcodes and their dynamic range, so
 * the peephole matcher, the compiler and the legacy miner cannot drift apart on
 * ids, operand order or opcode names.
 */

export const STATIC_SUPEROP_NAMES = [
  'JLT',
  'JGT',
  'JSEQ',
  'JBITNZ',
  'XOR_USHR',
  'ROTL',
  'ADD_JMP',
] as const;

export type StaticSuperopName = (typeof STATIC_SUPEROP_NAMES)[number];

export interface StaticSuperopMeta {
  readonly name: StaticSuperopName;
  readonly id: number;
  /** Permanent opcodes this superop replaces, in emission order. */
  readonly opcodes: readonly string[];
}

export const STATIC_SUPEROP_META: {
  readonly [K in StaticSuperopName]: StaticSuperopMeta;
} = {
  JLT: { name: 'JLT', id: 23, opcodes: ['LT', 'JMP_IF_FALSE'] },
  JGT: { name: 'JGT', id: 24, opcodes: ['GT', 'JMP_IF_FALSE'] },
  JSEQ: { name: 'JSEQ', id: 25, opcodes: ['SEQ', 'JMP_IF_FALSE'] },
  JBITNZ: { name: 'JBITNZ', id: 26, opcodes: ['BIT_AND', 'SEQ', 'JMP_IF_FALSE'] },
  XOR_USHR: { name: 'XOR_USHR', id: 27, opcodes: ['USHR', 'BIT_XOR'] },
  ROTL: { name: 'ROTL', id: 28, opcodes: ['SHL', 'USHR', 'BIT_OR'] },
  ADD_JMP: { name: 'ADD_JMP', id: 29, opcodes: ['ADD_I32', 'JMP'] },
};

export const STATIC_SUPEROP_IDS: ReadonlySet<number> = new Set(
  STATIC_SUPEROP_NAMES.map((name) => STATIC_SUPEROP_META[name].id),
);

/** Dynamic superop ids are allocated from this fixed point range. */
export const REGISTER_DYNAMIC_RANGE = {
  base: DYNAMIC_SUPEROP_BASE,
  count: MAX_DYNAMIC_SUPEROPS,
} as const;

export function isStaticSuperopName(name: string): name is StaticSuperopName {
  return (STATIC_SUPEROP_NAMES as readonly string[]).includes(name);
}

/** Resolves a logical opcode, including an ephemeral dynamic superop. */
export function registerDefinitionOf(
  op: number,
  superops?: readonly DynamicSuperopSpec[],
): OpDefinition | undefined {
  if (superops !== undefined) {
    const spec = dynamicSuperopSpec(superops, op);
    if (spec !== undefined) {
      return { id: spec.id, operands: spec.operands, flow: 'next' };
    }
  }
  return definitionOf(op);
}

/** Word length of a register instruction, dynamic superops included. */
export function registerInstructionSize(
  op: number,
  superops?: readonly DynamicSuperopSpec[],
): number {
  return instructionSize(op, superops);
}

export type { DynamicSuperopSpec, OperandKind };
