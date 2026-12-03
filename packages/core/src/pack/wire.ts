/**
 * Packed wire format constants (`docs/IR.md` §4.10).
 *
 * The writer (`pack/serialize.ts`), the reference reader and the emitted
 * decoder (`runtime/emit/unpack.ts`) share these values so flag assignments
 * cannot drift. The emitted decoder interpolates them back into numeric
 * literals, keeping its output identical to the previous hard-coded form.
 */
export const WIRE_VERSION = 5;

export const FLAG_ASYNC = 1;
export const FLAG_ARROW = 2;
export const FLAG_NODES = 4;
export const FLAG_ENGINE = 8;
export const FLAG_CHAOS = 16;
/** Function code stores physical opcode ids (`M3.1`). */
export const FLAG_ISA = 32;

export const NODE_FLAG_ENGINE = 1;
export const NODE_FLAG_PERMUTATION = 2;
export const NODE_FLAG_DIGEST = 4;
export const NODE_FLAG_SEALED = 8;

export const TAG_UNDEFINED = 0;
export const TAG_NULL = 1;
export const TAG_FALSE = 2;
export const TAG_TRUE = 3;
export const TAG_NUMBER = 4;
export const TAG_STRING = 5;
export const TAG_BIGINT = 6;
export const TAG_REGEXP = 7;
/** Masked UTF-16 code units (`M3.1`). */
export const TAG_BLINDED_STRING = 8;
/** Masked WTF-8/CESU-8 bytes (`M3.1`). */
export const TAG_BLINDED_STRING_WTF8 = 9;
