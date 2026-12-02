import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'oxc-parser';
import { describe, expect, it } from 'vitest';
import { compileModule } from '../src/backends/register.js';
import { lowerProgram } from '../src/ir/lower.js';
import type { FunctionIR, ModuleIR } from '../src/ir/types.js';
import { runtime } from '../src/index.js';

function runModule(code: string): unknown {
  const sandbox = Object.create(globalThis) as Record<string, unknown>;
  sandbox.out = undefined;
  const parsed = parseSync('regression.mjs', code, {
    sourceType: 'module',
    preserveParens: false,
  });
  if (parsed.errors.length > 0) {
    throw new Error(`Fixture parse error: ${parsed.errors[0]?.message ?? 'unknown'}`);
  }
  const { module } = lowerProgram(parsed.program, { sourceType: 'module' });
  runtime.runVm(compileModule(module), 0, [], { globals: sandbox });
  return sandbox.out;
}

describe('Phase 1 audit bug reproductions', () => {
  it('bug 1: drive() switch has no duplicate case Op.* labels', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const vmSource = readFileSync(join(here, '../src/runtime/vm.ts'), 'utf8');
    const counts = new Map<string, number>();
    for (const match of vmSource.matchAll(/\bcase\s+(Op\.[A-Z0-9_]+)\s*:/g)) {
      const label = match[1]!;
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const duplicates = [...counts.entries()].filter(([, count]) => count > 1);
    expect(duplicates).toEqual([]);
  });

  it('bug 2a: lowers and executes RegExp literals', () => {
    expect(runModule('out = /abc/i.test("xxABCyy");')).toBe(true);
    expect(runModule('out = /([0-9]+)/.exec("id=42")[1];')).toBe('42');
  });

  it('bug 2b: each evaluation of a RegExp literal produces a fresh instance without leaking lastIndex', () => {
    const distinct = runModule(`
      function makeRe() { return /a/g; }
      const r1 = makeRe();
      const r2 = makeRe();
      out = (r1 !== r2) && (r1.lastIndex === 0) && (r2.lastIndex === 0);
    `);
    expect(distinct).toBe(true);

    const indices = runModule(`
      function firstMatch(s) {
        const re = /a/g;
        const m = re.exec(s);
        return m ? m.index : -1;
      }
      out = firstMatch("aa") + ":" + firstMatch("aa");
    `);
    expect(indices).toBe('0:0');

    // Direct IR check: CONST with kind:'regexp' must yield a fresh RegExp per execution.
    const module: ModuleIR = {
      sourceType: 'module',
      strict: true,
      constants: [{ kind: 'regexp', pattern: 'a', flags: 'g' }],
      functions: [
        {
          id: 0,
          name: 'freshRe',
          strict: true,
          isAsync: false,
          isArrow: false,
          usesArguments: false,
          isMappedArguments: false,
          paramCount: 0,
          totalParams: 0,
          localCount: 1,
          capturedCells: [],
          exceptions: [],
          blocks: [
            {
              id: 0,
              loopDepth: 0,
              isHotLoop: false,
              ops: [{ op: 'CONST', dst: 0, constIdx: 0 }],
              terminator: { op: 'RET', valSlot: 0 },
            },
          ],
        },
      ],
    };
    const program = compileModule(module);
    const first = runtime.runVm(program, 0) as RegExp;
    first.lastIndex = 99;
    const second = runtime.runVm(program, 0) as RegExp;
    expect(first).toBeInstanceOf(RegExp);
    expect(second).toBeInstanceOf(RegExp);
    expect(second).not.toBe(first);
    expect(second.lastIndex).toBe(0);
  });

  it('bug 3: DEL_PROP boxes primitives instead of throwing Reflect non-object TypeError', () => {
    expect(runModule('out = delete (1).a;')).toBe(true);
    expect(runModule('out = delete "abc".foo;')).toBe(true);
    expect(runModule('out = delete true.x;')).toBe(true);
    expect(() => runModule('out = delete "abc"[0];')).toThrow(TypeError);
    expect(() => runModule('out = delete null.a;')).toThrow(TypeError);
    expect(() => runModule('out = delete undefined.a;')).toThrow(TypeError);

    // Sloppy DEL_PROP on non-configurable string index returns false without throwing.
    const a = new runtime.Assembler(3);
    a.loadConst(0, 'abc');
    a.loadConst(1, 0);
    a.delProp(2, 0, 1, false);
    a.ret(2);
    expect(runtime.runVm({ functions: [a.finish()] }, 0)).toBe(false);
  });

  it('bug 4: handlerAt selects the innermost enclosing handler when tryStart blocks are equal', () => {
    const buildFn = (exceptions: FunctionIR['exceptions']): FunctionIR => ({
      id: 0,
      name: 'nestedEqualStart',
      strict: true,
      isAsync: false,
      isArrow: false,
      usesArguments: false,
      isMappedArguments: false,
      paramCount: 0,
      totalParams: 0,
      localCount: 2,
      capturedCells: [],
      exceptions,
      blocks: [
        // Block 0: throws 'boom' (covered by both inner [0..0] and outer [0..1])
        {
          id: 0,
          loopDepth: 0,
          isHotLoop: false,
          ops: [{ op: 'CONST', dst: 0, constIdx: 0 }],
          terminator: { op: 'THROW', errSlot: 0 },
        },
        // Block 1: still inside outer [0..1], outside inner [0..0]
        {
          id: 1,
          loopDepth: 0,
          isHotLoop: false,
          ops: [{ op: 'CONST', dst: 0, constIdx: 1 }],
          terminator: { op: 'RET', valSlot: 0 },
        },
        // Block 2: inner catch returns 'inner'
        {
          id: 2,
          loopDepth: 0,
          isHotLoop: false,
          ops: [{ op: 'CONST', dst: 1, constIdx: 1 }],
          terminator: { op: 'RET', valSlot: 1 },
        },
        // Block 3: outer catch returns 'outer'
        {
          id: 3,
          loopDepth: 0,
          isHotLoop: false,
          ops: [{ op: 'CONST', dst: 1, constIdx: 2 }],
          terminator: { op: 'RET', valSlot: 1 },
        },
      ],
    });

    const constants = [
      { kind: 'string' as const, value: 'boom' },
      { kind: 'string' as const, value: 'inner' },
      { kind: 'string' as const, value: 'outer' },
    ];

    // Innermost-first order (per docs/IR.md §2 and lower.ts push order)
    const innerFirst = compileModule({
      sourceType: 'module',
      strict: true,
      constants,
      functions: [
        buildFn([
          { tryStartBlock: 0, tryEndBlock: 0, catchBlock: 2, catchSlot: 0, finallyBlock: null },
          { tryStartBlock: 0, tryEndBlock: 1, catchBlock: 3, catchSlot: 0, finallyBlock: null },
        ]),
      ],
    });
    expect(runtime.runVm(innerFirst, 0)).toBe('inner');

    // Outer-first order should also pick the strictly narrower inner handler
    const outerFirst = compileModule({
      sourceType: 'module',
      strict: true,
      constants,
      functions: [
        buildFn([
          { tryStartBlock: 0, tryEndBlock: 1, catchBlock: 3, catchSlot: 0, finallyBlock: null },
          { tryStartBlock: 0, tryEndBlock: 0, catchBlock: 2, catchSlot: 0, finallyBlock: null },
        ]),
      ],
    });
    expect(runtime.runVm(outerFirst, 0)).toBe('inner');
  });
});
