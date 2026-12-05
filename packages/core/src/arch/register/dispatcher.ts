import { js } from '../../js-ast/builders.js';
import type { JsExpr, JsStmt, SymId } from '../../js-ast/nodes.js';
import { deriveSubSeed } from '../../mutation/seed.js';

/**
 * Engine dispatcher topologies (`V2-8a`).
 *
 * A single `switch (op)` shape lets a parser lift every handler at once. Cold
 * engines pick a deterministic alternative; hot engines and `fast` keep the
 * flat switch so their dispatch cost is unchanged.
 */
export type DispatcherTopology =
  | 'flat-switch'
  | 'binary-if-tree'
  | 'two-level-switch'
  | 'next-table-hybrid';

export interface DispatchCase {
  readonly tests: readonly JsExpr[];
  readonly body: readonly JsStmt[];
  /** Set when the arm only advances `pc` and can live in a closure table. */
  readonly tableEligible?: boolean;
}

export interface DispatchResult {
  readonly statement: JsStmt;
  readonly hoisted: readonly JsStmt[];
}

export interface DispatcherOptions {
  readonly disc: JsExpr;
  readonly cases: readonly DispatchCase[];
  readonly defaultBody: readonly JsStmt[];
  readonly topology: DispatcherTopology;
  /** Temporary opcode word for non-switch topologies. */
  readonly scratch?: SymId;
  /** Closure-table symbols for `next-table-hybrid`. */
  readonly table?: SymId;
  readonly handler?: SymId;
}

const { id, lit, bin, un, call, prop, index, object, ifStmt } = js;

function stripTrailingBreak(body: readonly JsStmt[]): readonly JsStmt[] {
  const last = body[body.length - 1];
  return last?.kind === 'break' ? body.slice(0, -1) : body;
}

/** Control transfers cannot run inside a closure-table arm. */
function hasControlTransfer(stmts: readonly JsStmt[]): boolean {
  for (const stmt of stmts) {
    switch (stmt.kind) {
      case 'return':
      case 'throw':
      case 'break':
      case 'continue':
        return true;
      case 'block':
        if (hasControlTransfer(stmt.stmts)) return true;
        break;
      case 'if':
        if (hasControlTransfer(stmt.cons)) return true;
        if (stmt.alt !== undefined && hasControlTransfer(stmt.alt)) return true;
        break;
      case 'while':
        if (hasControlTransfer(stmt.body)) return true;
        break;
      case 'for_inf':
        if (hasControlTransfer(stmt.body)) return true;
        break;
      case 'for_range':
        if (hasControlTransfer(stmt.body)) return true;
        break;
      case 'switch':
        for (const entry of stmt.cases) {
          if (hasControlTransfer(entry.body)) return true;
        }
        if (stmt.defaultBody !== undefined && hasControlTransfer(stmt.defaultBody)) return true;
        break;
      case 'try':
        if (hasControlTransfer(stmt.block)) return true;
        if (stmt.catchBlock !== undefined && hasControlTransfer(stmt.catchBlock)) return true;
        if (stmt.finalizer !== undefined && hasControlTransfer(stmt.finalizer)) return true;
        break;
      default:
        break;
    }
  }
  return false;
}

function testValue(entry: DispatchCase): number | undefined {
  if (entry.tests.length !== 1) return undefined;
  const test = entry.tests[0]!;
  return test.kind === 'lit' && typeof test.value === 'number' ? test.value : undefined;
}

function flatSwitch(options: DispatcherOptions): JsStmt {
  return {
    kind: 'switch',
    disc: options.disc,
    cases: options.cases,
    defaultBody: options.defaultBody,
  };
}

function binaryTree(
  cases: readonly DispatchCase[],
  scratch: SymId,
  defaultBody: readonly JsStmt[],
): JsStmt[] {
  if (cases.length === 0) return [...defaultBody];
  const value = id(scratch);
  // Partition by individual physical opcodes, not by case: a merged case can
  // carry several opcodes that land on different sides of a split.
  type Point = { readonly test: number; readonly entry: DispatchCase };
  const points: Point[] = [];
  const seen = new Set<number>();
  for (const entry of cases) {
    for (const test of entry.tests) {
      if (test.kind !== 'lit' || typeof test.value !== 'number') continue;
      if (seen.has(test.value)) continue;
      seen.add(test.value);
      points.push({ test: test.value, entry });
    }
  }
  points.sort((left, right) => left.test - right.test);
  if (points.length === 0) return [...defaultBody];
  const leaf = (point: Point): JsStmt =>
    ifStmt(bin('===', value, lit(point.test)), stripTrailingBreak(point.entry.body), defaultBody);
  const tree = (entries: readonly Point[]): JsStmt => {
    if (entries.length === 1) return leaf(entries[0]!);
    const middle = Math.floor(entries.length / 2);
    const left = entries.slice(0, middle);
    const right = entries.slice(middle);
    return ifStmt(
      bin('<', value, lit(right[0]!.test)),
      [tree(left)],
      [tree(right)],
    );
  };
  return [tree(points)];
}

function buildBinary(options: DispatcherOptions, scratch: SymId): JsStmt {
  const entries = [...options.cases].sort(
    (left, right) => (testValue(left) ?? 0) - (testValue(right) ?? 0),
  );
  return {
    kind: 'block',
    stmts: [js.letDecl(scratch, options.disc), ...binaryTree(entries, scratch, options.defaultBody)],
  };
}

function buildTwoLevel(options: DispatcherOptions, scratch: SymId): JsStmt {
  const groups = new Map<number, { test: number; entry: DispatchCase }[]>();
  for (const entry of options.cases) {
    for (const test of entry.tests) {
      if (test.kind !== 'lit' || typeof test.value !== 'number') continue;
      const high = Math.floor(test.value / 16);
      const list = groups.get(high) ?? [];
      list.push({ test: test.value, entry });
      groups.set(high, list);
    }
  }
  const outerCases = [...groups.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([high, entries]) => {
      const seen = new Set<number>();
      const innerCases = entries
        .filter(({ test }) => {
          if (seen.has(test)) return false;
          seen.add(test);
          return true;
        })
        .map(({ test, entry }) => ({
          tests: [lit(test & 15)],
          body: entry.body,
        }));
      const inner: JsStmt = {
        kind: 'switch',
        disc: bin('&', id(scratch), lit(15)),
        cases: innerCases,
        defaultBody: options.defaultBody,
      };
      return { tests: [lit(high)], body: [inner, js.breakStmt()] };
    });
  return {
    kind: 'block',
    stmts: [
      js.letDecl(scratch, options.disc),
      {
        kind: 'switch',
        disc: bin('>>>', id(scratch), lit(4)),
        cases: outerCases,
        defaultBody: options.defaultBody,
      },
    ],
  };
}

function buildHybrid(
  options: DispatcherOptions,
  scratch: SymId,
  table: SymId,
  handler: SymId,
): DispatchResult {
  const tableCases = options.cases.filter(
    (entry) =>
      entry.tableEligible === true &&
      testValue(entry) !== undefined &&
      !hasControlTransfer(stripTrailingBreak(entry.body)),
  );
  if (tableCases.length === 0) {
    return { statement: buildBinary(options, scratch), hoisted: [] };
  }
  const inline = options.cases.filter((entry) => !tableCases.includes(entry));
  const entries = tableCases.map((entry) => ({
    key: String(testValue(entry)),
    value: js.fn([], stripTrailingBreak(entry.body), { isArrow: true }),
  }));
  const callHandler = js.exprStmt(call(id(handler)));
  const fallback =
    inline.length === 0
      ? options.defaultBody
      : binaryTree(
          [...inline].sort(
            (left, right) => (testValue(left) ?? 0) - (testValue(right) ?? 0),
          ),
          scratch,
          options.defaultBody,
        );
  return {
    statement: {
      kind: 'block',
      stmts: [
        js.letDecl(scratch, options.disc),
        js.constDecl(handler, index(id(table), id(scratch))),
        ifStmt(bin('!==', id(handler), un('void', lit(0))), [callHandler], fallback),
      ],
    },
    // Declare the closure table once, outside the dispatch loop.
    hoisted: [js.constDecl(table, object(entries))],
  };
}

export function buildDispatcher(options: DispatcherOptions): DispatchResult {
  switch (options.topology) {
    case 'flat-switch':
      return { statement: flatSwitch(options), hoisted: [] };
    case 'binary-if-tree': {
      if (options.scratch === undefined) {
        throw new RangeError('binary-if-tree dispatch needs a scratch symbol');
      }
      return { statement: buildBinary(options, options.scratch), hoisted: [] };
    }
    case 'two-level-switch': {
      if (options.scratch === undefined) {
        throw new RangeError('two-level-switch dispatch needs a scratch symbol');
      }
      return { statement: buildTwoLevel(options, options.scratch), hoisted: [] };
    }
    case 'next-table-hybrid': {
      if (
        options.scratch === undefined ||
        options.table === undefined ||
        options.handler === undefined
      ) {
        throw new RangeError('next-table-hybrid dispatch needs scratch/table/handler symbols');
      }
      return buildHybrid(options, options.scratch, options.table, options.handler);
    }
  }
}

export function coldDispatcherPool(seed: number): readonly DispatcherTopology[] {
  return ['binary-if-tree', 'two-level-switch', 'next-table-hybrid'];
}

export interface DispatcherTopologyOptions {
  readonly polymorphic: boolean;
  /** Engines that own a hot node (`V2-8b-3b`); they keep the flat switch. */
  readonly hotEngines?: ReadonlySet<number>;
  readonly seed: number;
}

/**
 * Picks the dispatch shape for one engine. The topology is engine-count
 * agnostic: callers pass the engines the program actually uses.
 */
export function selectDispatcherTopology(
  engine: number | undefined,
  options: DispatcherTopologyOptions,
): DispatcherTopology {
  if (!options.polymorphic) return 'flat-switch';
  if (engine === 0) return 'flat-switch';
  if (engine !== undefined && options.hotEngines?.has(engine) === true) {
    return 'flat-switch';
  }
  const key = engine === undefined ? 'single' : String(engine);
  const pool = coldDispatcherPool(options.seed);
  return pool[deriveSubSeed(options.seed, `dispatch:${key}`) % pool.length]!;
}

export interface DispatchSlicePlan {
  /** Sorted engine ids that need a node-slice function. */
  readonly engines: readonly number[];
  /** True when the program is split into `_d<engine>` functions. */
  readonly sliced: boolean;
}

/**
 * Decides whether to emit one dispatcher loop per engine. The plan is derived
 * from the program's engine set instead of a fixed engine count.
 */
export function planDispatchSlices(
  engineIds: Iterable<number>,
  nodeSlices: boolean,
): DispatchSlicePlan {
  const engines = [...new Set(engineIds)]
    .filter((engine) => Number.isInteger(engine) && engine >= 0)
    .sort((left, right) => left - right);
  return { engines, sliced: nodeSlices && engines.length > 1 };
}
