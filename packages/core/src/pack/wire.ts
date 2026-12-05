/**
 * Packed wire format constants (`docs/IR.md` §4.10, `V2-8c`).
 *
 * The writer (`pack/serialize.ts`), the reference reader and the emitted
 * decoder (`runtime/codegen/unpack.ts`) share these values so flag assignments
 * cannot drift. The emitted decoder interpolates them back into numeric
 * literals, keeping its output identical to the previous hard-coded form.
 */
export const WIRE_VERSION = 6;

export const FLAG_ASYNC = 1;
export const FLAG_ARROW = 2;
export const FLAG_NODES = 4;
export const FLAG_ENGINE = 8;
export const FLAG_CHAOS = 16;
/** Function code stores physical opcode ids (`M3.1`). */
export const FLAG_ISA = 32;
/** `fn.rk` root-key patch (`V2-8c`). */
export const FLAG_ROOT_KEY = 64;
/** `fn.eh` expected full-chain hash for `passive`/`trap` overrides (`V2-8c`). */
export const FLAG_EXPECTED_HASH = 128;

export const NODE_FLAG_ENGINE = 1;
export const NODE_FLAG_PERMUTATION = 2;
export const NODE_FLAG_DIGEST = 4;
export const NODE_FLAG_SEALED = 8;
/** Tier 1 quiescent slot bitset (`V2-8e`). */
export const NODE_FLAG_QUIESCENT = 16;
/** Rolling Fetch mask (`V2-8c`). */
export const NODE_FLAG_ROLLING = 32;
/** Reserved path-accumulated state extension (`V2-9`). */
export const NODE_FLAG_PATH_HASH = 64;
/** Reserved heterogeneous architecture id (`V2-9`). */
export const NODE_FLAG_ARCH = 128;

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
/** Masked palette indices (`V2-8c` constRecord). */
export const TAG_PALETTE_STRING = 10;
