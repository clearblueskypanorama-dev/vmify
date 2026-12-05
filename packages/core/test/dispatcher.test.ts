import { describe, expect, it } from 'vitest';
import {
  buildDispatcher,
  type DispatcherTopology,
} from '../src/arch/register/dispatcher.js';
import { obfuscate } from '../src/index.js';
import {
  createRuntimeBuildSession,
  printStatements,
} from '../src/js-ast/index.js';
import { js } from '../src/js-ast/builders.js';

const VALUES = [3, 5, 9, 16, 17, 31, 47, 53, 100, 141, 200, 255];
const TOPOLOGIES: readonly DispatcherTopology[] = [
  'flat-switch',
  'binary-if-tree',
  'two-level-switch',
  'next-table-hybrid',
];

function buildTable(topology: DispatcherTopology): (value: number) => number {
  const session = createRuntimeBuildSession({ seed: 1 });
  const x = session.context.freshSym('x');
  const result = session.context.freshSym('r');
  const scratch = session.context.freshSym('s');
  const table = session.context.freshSym('t');
  const handler = session.context.freshSym('h');
  const built = buildDispatcher({
    disc: js.id(x),
    cases: VALUES.map((value) => ({
      tests: [js.lit(value)],
      body: [
        js.exprStmt(js.assign(js.id(result), js.lit(value * 2))),
        js.breakStmt(),
      ],
      tableEligible: value % 2 === 0,
    })),
    defaultBody: [
      {
        kind: 'throw',
        arg: js.newExpr(js.global('RangeError'), [js.lit('bad op')]),
      },
    ],
    topology,
    scratch,
    table,
    handler,
  });
  const source = printStatements(
    [js.letDecl(result), ...built.hoisted, built.statement, js.ret(js.id(result))],
    session.arena,
  );
  return new Function(
    `return function(${session.arena.nameOf(x)}) {${source}};`,
  )() as (value: number) => number;
}

describe('engine dispatcher topologies (V2-8a)', () => {
  for (const topology of TOPOLOGIES) {
    it(`${topology} dispatches every opcode and rejects unknown ones`, () => {
      const dispatch = buildTable(topology);
      for (const value of VALUES) expect(dispatch(value)).toBe(value * 2);
      for (const value of [4, 6, 128]) {
        expect(() => dispatch(value)).toThrow(/bad op/);
      }
    });
  }

  it('varies the hardened dispatcher shape across seeds', () => {
    const source = `
      function clamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }
      function fold(xs) {
        let s = 0;
        for (let i = 0; i < xs.length; i++) s = (s + clamp(xs[i], 0, 50)) | 0;
        return s;
      }
      globalThis.__dispatch_out = fold([7, 19, 31, 43]);
    `;
    const signatures = new Set<string>();
    let expected: unknown;
    for (const seed of [1, 2, 3, 4, 5]) {
      (globalThis as Record<string, unknown>).__dispatch_out = undefined;
      const out = obfuscate(source, {
        preset: 'hardened',
        mode: 'full',
        seed,
        packaging: 'literal',
      });
      new Function(out.code)();
      const value = (globalThis as Record<string, unknown>).__dispatch_out;
      if (expected === undefined) expected = value;
      expect(value).toBe(expected);
      signatures.add(
        [
          /\["\d+"\]: \(\) =>/.test(out.code) ? 'table' : '',
          />>> 4\)/.test(out.code) ? 'two-level' : '',
          /if \([^)]*< \d+\) \{/.test(out.code) ? 'binary' : '',
        ]
          .filter(Boolean)
          .join('+') || 'flat',
      );
    }
    expect(signatures.size).toBeGreaterThan(1);
  });
});
