import { base64Encode } from '../../pack/base64.js';
import { maskedStringBytes, type StringBlindingMode } from '../../pack/blind.js';
import type { VmFunction } from '../types.js';

export interface SerializeConstOptions {
  readonly blinded?: {
    readonly table: ReadonlyMap<string, { readonly maskSeed: number }>;
    readonly mode: StringBlindingMode;
  };
}

function serializeConst(value: unknown, options: SerializeConstOptions = {}): string {
  if (value === undefined) return 'void 0';
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return '-0';
    if (Number.isNaN(value)) return 'NaN';
    if (value === Infinity) return 'Infinity';
    if (value === -Infinity) return '-Infinity';
    return String(value);
  }
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (typeof value === 'string') {
    const entry = options.blinded?.table.get(value);
    if (options.blinded !== undefined && entry !== undefined) {
      const masked = maskedStringBytes(value, entry.maskSeed, options.blinded.mode);
      return `_bs(${JSON.stringify(base64Encode(masked))},${String(entry.maskSeed)})`;
    }
    return JSON.stringify(value);
  }
  throw new TypeError(`Unsupported VM constant value type: ${typeof value}`);
}

function serializeBlocks(blocks: NonNullable<VmFunction['blocks']>): string {
  return `b:[${blocks.map((b) => `[${String(b.id)},${String(b.offset)}]`).join(',')}]`;
}

function serializeHandlers(handlers: NonNullable<VmFunction['handlers']>): string {
  return `h:[${handlers
    .map((h) => {
      const base = `[${String(h.tryStart)},${String(h.tryEnd)},${String(h.catchOffset)},${h.catchSlot === null ? -1 : String(h.catchSlot)}`;
      return h.catchNode === undefined ? `${base}]` : `${base},${String(h.catchNode)}]`;
    })
    .join(',')}]`;
}

/**
 * Emits one function literal. Mesh functions drop the top-level `c`/`k`
 * because they are identical to `nodes[0]`.
 */
export function serializeFunction(
  fn: VmFunction,
  options: SerializeConstOptions = {},
): string {
  const hasNodes = fn.nodes !== undefined && fn.nodes.length > 0;
  const fields: string[] = hasNodes
    ? [`s:${String(fn.slotCount)}`, `p:${String(fn.paramCount)}`]
    : [
        `c:new Uint16Array([${Array.from(fn.code).join(',')}])`,
        `k:[${fn.consts.map((value) => serializeConst(value, options)).join(',')}]`,
        `s:${String(fn.slotCount)}`,
        `p:${String(fn.paramCount)}`,
      ];
  if (fn.capturedSlots.length > 0) {
    fields.push(`u:[${fn.capturedSlots.join(',')}]`);
  }
  if (hasNodes) {
    fields.push(
      `n:[${fn.nodes!
        .map((node) => {
          const nodeFields = [
            `c:new Uint16Array([${Array.from(node.code).join(',')}])`,
            `k:[${node.consts.map((value) => serializeConst(value, options)).join(',')}]`,
          ];
          if (node.engine !== undefined) nodeFields.push(`e:${String(node.engine)}`);
          if (node.permutation !== undefined) {
            nodeFields.push(`y:[${node.permutation.join(',')}]`);
          }
          if (node.digest !== undefined) nodeFields.push(`d:${String(node.digest)}`);
          if (node.sealed === true) nodeFields.push('l:1');
          if (node.blocks.length > 0) nodeFields.push(serializeBlocks(node.blocks));
          if (node.handlers.length > 0) nodeFields.push(serializeHandlers(node.handlers));
          return `{${nodeFields.join(',')}}`;
        })
        .join(',')}]`,
    );
  } else if (
    fn.blocks !== undefined &&
    fn.blocks.length > 0 &&
    fn.handlers !== undefined &&
    fn.handlers.length > 0
  ) {
    fields.push(serializeBlocks(fn.blocks));
    fields.push(serializeHandlers(fn.handlers));
  }
  if (fn.chaos !== undefined && fn.chaos.length > 0) {
    fields.push(
      `x:[${fn.chaos
        .map(
          (edge) =>
            `[${edge.hops
              .map(
                (hop) =>
                  `[${String(hop.engine)},${String(hop.ticket)},new Uint8Array([${Array.from(hop.prog).join(',')}])]`,
              )
              .join(',')}]`,
        )
        .join(',')}]`,
    );
  }
  if (fn.isAsync === true) fields.push('a:1');
  if (fn.isArrow === true) fields.push('w:1');
  if (fn.engine !== undefined) fields.push(`e:${String(fn.engine)}`);
  return `{${fields.join(',')}}`;
}
