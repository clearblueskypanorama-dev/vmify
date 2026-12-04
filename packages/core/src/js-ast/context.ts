import { deriveSubSeed } from '../mutation/seed.js';
import { createSymbolArena, type SymbolArena } from './hygiene.js';
import type { JsExpr, JsStmt, SymId } from './nodes.js';

/**
 * Runtime build context (`V2-1`). Plugins register helpers here; the context
 * resolves dependencies once, captures intrinsics once and exposes the two
 * interceptors every handler must use for constants and Int32 math.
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

export interface RuntimeHelperDef {
  readonly id: string;
  readonly requires?: readonly string[];
  build(ctx: RuntimeBuildContext): { readonly sym: SymId; readonly stmts: readonly JsStmt[] };
}

export type ReadConst = (frame: FrameSymbols, indexExpr: JsExpr) => JsExpr;
export type EmitInt32Binary = (
  op: 'ADD_I32' | 'SUB_I32' | 'BIT_XOR',
  lhs: JsExpr,
  rhs: JsExpr,
) => JsExpr;

export interface RuntimeBuildContext {
  freshSym(hint?: string): SymId;
  /** Capture a global path once at the top of the IIFE. */
  captureIntrinsic(path: readonly [string, ...string[]]): SymId;
  /** Emit a registered helper and its dependencies exactly once. */
  useHelper(def: RuntimeHelperDef): SymId;
  subSeed(namespace: string): number;
  readConst: ReadConst;
  emitInt32Binary: EmitInt32Binary;
}

export interface RuntimeBuildSession {
  readonly context: RuntimeBuildContext;
  readonly arena: SymbolArena;
  registerHelper(def: RuntimeHelperDef): void;
  /** Top-level declarations in dependency order. */
  topStatements(): readonly JsStmt[];
}

export interface RuntimeBuildOptions {
  readonly seed?: number;
  readonly wrapReadConst?: (next: ReadConst) => ReadConst;
  readonly wrapInt32Binary?: (next: EmitInt32Binary) => EmitInt32Binary;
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

export function createRuntimeBuildSession(options: RuntimeBuildOptions = {}): RuntimeBuildSession {
  const arena = createSymbolArena(options.seed ?? 0);
  const top: JsStmt[] = [];
  const intrinsics = new Map<string, SymId>();
  const helpers = new Map<string, SymId>();
  const registry = new Map<string, RuntimeHelperDef>();
  const building = new Set<string>();

  let readConst = defaultReadConst;
  if (options.wrapReadConst !== undefined) readConst = options.wrapReadConst(readConst);
  let emitInt32Binary = defaultInt32Binary;
  if (options.wrapInt32Binary !== undefined) {
    emitInt32Binary = options.wrapInt32Binary(emitInt32Binary);
  }

  const context: RuntimeBuildContext = {
    freshSym(hint?: string): SymId {
      return arena.fresh(hint);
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
      top.push({ kind: 'decl', declKind: 'const', bindings: [{ sym, init: expr }] });
      intrinsics.set(key, sym);
      return sym;
    },
    useHelper(def): SymId {
      const done = helpers.get(def.id);
      if (done !== undefined) return done;
      if (building.has(def.id)) {
        throw new RangeError(`helper dependency cycle at ${def.id}`);
      }
      building.add(def.id);
      registry.set(def.id, def);
      for (const dependency of def.requires ?? []) {
        const target = registry.get(dependency);
        if (target === undefined) {
          throw new RangeError(`helper ${def.id} requires unknown helper ${dependency}`);
        }
        context.useHelper(target);
      }
      const built = def.build(context);
      top.push(...built.stmts);
      helpers.set(def.id, built.sym);
      building.delete(def.id);
      return built.sym;
    },
    subSeed(namespace: string): number {
      return deriveSubSeed(options.seed ?? 0, namespace);
    },
    readConst,
    emitInt32Binary,
  };

  return {
    context,
    arena,
    registerHelper(def: RuntimeHelperDef): void {
      const existing = registry.get(def.id);
      if (existing !== undefined && existing !== def) {
        throw new RangeError(`helper ${def.id} registered twice`);
      }
      registry.set(def.id, def);
    },
    topStatements(): readonly JsStmt[] {
      return [...top];
    },
  };
}
