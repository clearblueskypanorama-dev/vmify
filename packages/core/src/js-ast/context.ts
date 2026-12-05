import { deriveSubSeed } from '../mutation/seed.js';
import { createSymbolArena, type SymbolArena } from './hygiene.js';
import type { JsExpr, JsStmt, SymId } from './nodes.js';

/**
 * Runtime build context (`V2-1`, `V2-7.3`). Plugins register helper groups
 * here; the context resolves dependencies once, captures intrinsics once and
 * exposes the two interceptors every handler must use for constants and Int32
 * math.
 */

export interface FrameSymbols {
  readonly ctx: SymId;
  readonly exec: SymId;
  readonly frames: SymId;
  readonly frame: SymId;
  readonly slots: SymId;
  readonly code: SymId;
  readonly consts: SymId;
  readonly pc: SymId;
  readonly thisVal: SymId;
}

export type HelperStage = 'pre-table' | 'runtime';

export interface RuntimeHelperGroupDef<
  TExports extends Record<string, SymId> = Record<string, SymId>,
> {
  readonly id: string;
  /**
   * `pre-table` helpers are declared before the program constant table (`P`).
   * Every helper defaults to `runtime`.
   */
  readonly stage?: HelperStage;
  readonly requires?: readonly RuntimeHelperGroupDef<Record<string, SymId>>[];
  build(ctx: RuntimeBuildContext): {
    readonly exports: TExports;
    readonly stmts: readonly JsStmt[];
  };
}

/** Single-function helper (`V2-1` compatibility shape). */
export type RuntimeHelperDef = RuntimeHelperGroupDef<{ readonly fn: SymId }>;

export type ReadConst = (frame: FrameSymbols, indexExpr: JsExpr) => JsExpr;
export type EmitInt32Binary = (
  op: 'ADD_I32' | 'SUB_I32' | 'BIT_XOR',
  lhs: JsExpr,
  rhs: JsExpr,
) => JsExpr;
/** Reads one slot; the default is the raw `slots[index]` access. */
export type ReadSlot = (frame: JsExpr, slots: JsExpr, index: JsExpr) => JsExpr;
/** Writes one slot; the default is the raw `slots[index] = value` assignment. */
export type WriteSlot = (
  frame: JsExpr,
  slots: JsExpr,
  index: JsExpr,
  value: JsExpr,
) => JsStmt;

export interface RuntimeBuildContext {
  /** Avoid post-load-hookable built-ins in the security core (`V2-8a`). */
  readonly zeroIntrinsicCore: boolean;
  freshSym(hint?: string): SymId;
  /** Capture a global path once at the top of the IIFE. */
  captureIntrinsic(path: readonly [string, ...string[]]): SymId;
  /** Capture a prototype method through `uncurryThis` once (`V2-8a`). */
  captureMethod(path: readonly [string, 'prototype', string]): SymId;
  /** Build a registered helper group and its dependencies exactly once. */
  useHelperGroup<TExports extends Record<string, SymId>>(
    def: RuntimeHelperGroupDef<TExports>,
  ): TExports;
  /** Convenience wrapper for a single-function helper. */
  useHelper(def: RuntimeHelperDef): SymId;
  subSeed(namespace: string): number;
  /** Printed arena name for a symbol (raw-support emitters, `V2-8c`). */
  symbolName(sym: SymId): string;
  readConst: ReadConst;
  emitInt32Binary: EmitInt32Binary;
  /** Slot access interceptor (`V2-8e`); defaults to raw array access. */
  readSlot: ReadSlot;
  writeSlot: WriteSlot;
}

export interface RuntimeBuildSession {
  readonly context: RuntimeBuildContext;
  readonly arena: SymbolArena;
  registerHelper(def: RuntimeHelperGroupDef): void;
  /** Top-level declarations in dependency order, per emission stage. */
  topStatements(stage?: HelperStage): readonly JsStmt[];
}

export interface RuntimeBuildOptions {
  readonly seed?: number;
  /**
   * Replace built-in calls on the security core with primitive/bitwise
   * equivalents (`V2-8a`). Fast and balanced leave this off so their output
   * stays byte-identical.
   */
  readonly zeroIntrinsicCore?: boolean;
  readonly wrapReadConst?: (next: ReadConst) => ReadConst;
  readonly wrapInt32Binary?: (next: EmitInt32Binary) => EmitInt32Binary;
  /** Wrap the raw slot accessors (`V2-8e`); the default emits a plain index. */
  readonly wrapReadSlot?: (next: ReadSlot) => ReadSlot;
  readonly wrapWriteSlot?: (next: WriteSlot) => WriteSlot;
}

const bin = (op: string, left: JsExpr, right: JsExpr): JsExpr => ({
  kind: 'bin',
  op,
  left,
  right,
});
const lit = (value: number): JsExpr => ({ kind: 'lit', value });

const defaultReadConst: ReadConst = (frame, indexExpr) => ({
  kind: 'index',
  obj: { kind: 'id', sym: frame.consts },
  index: indexExpr,
});

const defaultInt32Binary: EmitInt32Binary = (op, lhs, rhs) => {
  if (op === 'BIT_XOR') return bin('^', lhs, rhs);
  const sum = bin(op === 'ADD_I32' ? '+' : '-', lhs, rhs);
  return bin('|', sum, lit(0));
};

const defaultReadSlot: ReadSlot = (_frame, slots, index) => ({
  kind: 'index',
  obj: slots,
  index,
});

const defaultWriteSlot: WriteSlot = (_frame, slots, index, value) => ({
  kind: 'expr',
  expr: { kind: 'assign', op: '=', target: { kind: 'index', obj: slots, index }, value },
});

export function createRuntimeBuildSession(options: RuntimeBuildOptions = {}): RuntimeBuildSession {
  const arena = createSymbolArena(options.seed ?? 0);
  const zeroIntrinsicCore = options.zeroIntrinsicCore === true;
  const stages: Record<HelperStage, JsStmt[]> = { 'pre-table': [], runtime: [] };
  const intrinsics = new Map<string, SymId>();
  const methods = new Map<string, SymId>();
  let uncurrySym: SymId | undefined;
  const pending = new Map<string, RuntimeHelperGroupDef>();
  const built = new Map<
    string,
    { readonly def: RuntimeHelperGroupDef; readonly exports: Record<string, SymId> }
  >();
  const building = new Set<string>();
  let currentStage: HelperStage = 'runtime';

  let readConst = defaultReadConst;
  if (options.wrapReadConst !== undefined) readConst = options.wrapReadConst(readConst);
  let emitInt32Binary = defaultInt32Binary;
  if (options.wrapInt32Binary !== undefined) {
    emitInt32Binary = options.wrapInt32Binary(emitInt32Binary);
  }
  let readSlot = defaultReadSlot;
  if (options.wrapReadSlot !== undefined) readSlot = options.wrapReadSlot(readSlot);
  let writeSlot = defaultWriteSlot;
  if (options.wrapWriteSlot !== undefined) writeSlot = options.wrapWriteSlot(writeSlot);

  const context: RuntimeBuildContext = {
    zeroIntrinsicCore,
    freshSym(hint?: string): SymId {
      return arena.fresh(hint);
    },
    captureMethod(path): SymId {
      const key = path.join('.');
      const existing = methods.get(key);
      if (existing !== undefined) return existing;
      if (uncurrySym === undefined) {
        const fnCall = context.captureIntrinsic(['Function', 'prototype', 'call']);
        const fnBind = context.captureIntrinsic(['Function', 'prototype', 'bind']);
        // `Function.prototype.bind.bind(Function.prototype.call)`: the
        // standard `uncurryThis` that keeps the receiver explicit.
        uncurrySym = arena.fresh('uc');
        stages[currentStage].push({
          kind: 'decl',
          declKind: 'const',
          bindings: [
            {
              sym: uncurrySym,
              init: {
                kind: 'call',
                callee: { kind: 'raw_prop', obj: { kind: 'id', sym: fnBind }, prop: 'bind' },
                args: [{ kind: 'id', sym: fnCall }],
              },
            },
          ],
        });
      }
      let expr: JsExpr = { kind: 'global', name: path[0] };
      for (const part of path.slice(1)) {
        expr = { kind: 'raw_prop', obj: expr, prop: part };
      }
      const sym = arena.fresh(path[2]);
      stages[currentStage].push({
        kind: 'decl',
        declKind: 'const',
        bindings: [
          {
            sym,
            init: { kind: 'call', callee: { kind: 'id', sym: uncurrySym }, args: [expr] },
          },
        ],
      });
      methods.set(key, sym);
      return sym;
    },
    captureIntrinsic(path): SymId {
      const key = path.join('.');
      const existing = intrinsics.get(key);
      if (existing !== undefined) return existing;
      let expr: JsExpr = { kind: 'global', name: path[0] };
      for (const part of path.slice(1)) {
        expr = { kind: 'raw_prop', obj: expr, prop: part };
      }
      const sym = arena.fresh(path.join('_'));
      stages[currentStage].push({
        kind: 'decl',
        declKind: 'const',
        bindings: [{ sym, init: expr }],
      });
      intrinsics.set(key, sym);
      return sym;
    },
    useHelperGroup<TExports extends Record<string, SymId>>(
      def: RuntimeHelperGroupDef<TExports>,
    ): TExports {
      const done = built.get(def.id);
      if (done !== undefined) {
        // Vertical plugins may declare the same shared group (for example the
        // key chain used by integrity and node-pool). The first declaration
        // builds it; later declarations reuse its exports.
        return done.exports as TExports;
      }
      if (building.has(def.id)) {
        throw new RangeError(`helper dependency cycle at ${def.id}`);
      }
      const stage = def.stage ?? 'runtime';
      building.add(def.id);
      try {
        for (const dependency of def.requires ?? []) {
          if (stage === 'pre-table' && (dependency.stage ?? 'runtime') !== 'pre-table') {
            throw new RangeError(
              `pre-table helper ${def.id} cannot require runtime helper ${dependency.id}`,
            );
          }
          context.useHelperGroup(dependency);
        }
        const previous = currentStage;
        currentStage = stage;
        let result: { readonly exports: TExports; readonly stmts: readonly JsStmt[] };
        try {
          result = def.build(context);
        } finally {
          currentStage = previous;
        }
        stages[stage].push(...result.stmts);
        built.set(def.id, { def, exports: result.exports });
        return result.exports;
      } finally {
        building.delete(def.id);
      }
    },
    useHelper(def): SymId {
      return context.useHelperGroup(def).fn;
    },
    subSeed(namespace: string): number {
      return deriveSubSeed(options.seed ?? 0, namespace);
    },
    symbolName(sym: SymId): string {
      return arena.nameOf(sym);
    },
    readConst,
    emitInt32Binary,
    readSlot,
    writeSlot,
  };

  return {
    context,
    arena,
    registerHelper(def: RuntimeHelperGroupDef): void {
      const existing = pending.get(def.id);
      if (existing !== undefined && existing !== def) {
        throw new RangeError(`helper ${def.id} registered twice`);
      }
      pending.set(def.id, def);
    },
    topStatements(stage?: HelperStage): readonly JsStmt[] {
      if (stage !== undefined) return [...stages[stage]];
      return [...stages['pre-table'], ...stages.runtime];
    },
  };
}
