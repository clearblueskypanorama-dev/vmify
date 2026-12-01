/**
 * Re-export of the derived instruction set. The authoritative declaration lives
 * in `packages/core/src/isa/spec.ts`.
 */
export {
  Op,
  OPS,
  definitionOf,
  instructionSize,
  opcodeName,
  type Opcode,
  type OpDefinition,
  type OpName,
  type OperandKind,
} from '../isa/spec.js';
