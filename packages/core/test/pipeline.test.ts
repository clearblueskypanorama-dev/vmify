import { describe, expect, it } from 'vitest';
import * as core from '../src/index.js';
import type { MeshModuleGraph } from '../src/graph/types.js';
import type {
  BundleArtifact,
  FeaturePlugin,
  RuntimeHooks,
} from '../src/pipeline/types.js';
import {
  buildFrameEnter,
  buildFrameRelease,
  buildReleaseFrames,
  buildReleaseFunction,
} from '../src/pipeline/lifecycle.js';
import {
  collectRuntimeHooks,
  composeInt32Binary,
  composeReadConst,
  orderPlugins,
  runPipeline,
} from '../src/pipeline/runner.js';
import type { EmitInt32Binary, ReadConst } from '../src/js-ast/context.js';
import { createRuntimeBuildSession } from '../src/js-ast/context.js';
import type { JsExpr, JsStmt, SymId } from '../src/js-ast/nodes.js';
import { printExpression, printProgram } from '../src/js-ast/printer.js';

function emptyGraph(): MeshModuleGraph {
  return { constants: [], functions: [], entries: [], metadata: new Map() };
}

function emptyArtifact(): BundleArtifact {
  return { nodes: [], superops: [], metadata: new Map() };
}

function plugin(
  id: string,
  extra: Omit<Partial<FeaturePlugin<unknown>>, 'id'> = {},
): FeaturePlugin<unknown> {
  return { id, ...extra };
}

function id(sym: SymId): JsExpr {
  return { kind: 'id', sym };
}

function lit(value: number): JsExpr {
  return { kind: 'lit', value };
}

function exprStmt(sym: SymId, arg: SymId): JsStmt {
  return { kind: 'expr', expr: { kind: 'call', callee: id(sym), args: [id(arg)] } };
}

describe('pipeline runner (V2-3a)', () => {
  it('orders plugins by requires and runAfter with a stable id tie-break', () => {
    const order = orderPlugins([
      plugin('d'),
      plugin('c', { requires: ['a'] }),
      plugin('b', { runAfter: ['a'] }),
      plugin('a'),
    ]);
    expect(order.map((entry) => entry.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('ignores runAfter entries that are not enabled', () => {
    const order = orderPlugins([plugin('b', { runAfter: ['missing'] }), plugin('a')]);
    expect(order.map((entry) => entry.id)).toEqual(['a', 'b']);
  });

  it('rejects duplicate ids, missing requires and cycles', () => {
    expect(() => orderPlugins([plugin('a'), plugin('a')])).toThrow(/twice/);
    expect(() => orderPlugins([plugin('a', { requires: ['missing'] })])).toThrow(/missing/);
    expect(() =>
      orderPlugins([
        plugin('a', { requires: ['b'] }),
        plugin('b', { requires: ['a'] }),
      ]),
    ).toThrow(/cycle/);
  });

  it('runs graph, artifact and option stages in dependency order', () => {
    const log: string[] = [];
    const make = (name: string): FeaturePlugin<unknown> => ({
      id: name,
      validateOptions: () => log.push(`validate:${name}`),
      transformGraph: (graph) => {
        log.push(`graph:${name}`);
        return graph;
      },
      transformArtifact: (artifact) => {
        log.push(`artifact:${name}`);
        return artifact;
      },
      createRuntimeHooks: () => {
        log.push(`hooks:${name}`);
        return {};
      },
    });
    const result = runPipeline(
      emptyGraph(),
      emptyArtifact(),
      [make('b'), make('a', { requires: [] }), make('c', { requires: ['a'] })],
      {},
      7,
    );
    expect(result.hooks).toHaveLength(3);
    expect(log).toEqual([
      'validate:a',
      'validate:b',
      'validate:c',
      'graph:a',
      'graph:b',
      'graph:c',
      'artifact:a',
      'artifact:b',
      'artifact:c',
      'hooks:a',
      'hooks:b',
      'hooks:c',
    ]);
  });

  it('collects hooks in the same order as the artifact stage', () => {
    const hooks = collectRuntimeHooks(
      [plugin('a', { createRuntimeHooks: () => ({}) }), plugin('b')],
      {},
      emptyArtifact(),
    );
    expect(hooks).toHaveLength(1);
  });

  it('composes constant and Int32 interceptors with the last plugin outermost', () => {
    const session = createRuntimeBuildSession({ seed: 1 });
    const frame = {
      ctx: session.arena.fresh(),
      exec: session.arena.fresh(),
      frames: session.arena.fresh(),
      frame: session.arena.fresh(),
      slots: session.arena.fresh(),
      code: session.arena.fresh(),
      consts: session.arena.fresh(),
      pc: session.arena.fresh(),
      thisVal: session.arena.fresh(),
    };
    const base: ReadConst = (f, index) => ({
      kind: 'index',
      obj: id(f.consts),
      index,
    });
    const hooks: RuntimeHooks[] = [
      {
        wrapConstRead: (next) => (f, idx) => ({
          kind: 'bin',
          op: '+',
          left: next(f, idx),
          right: lit(1),
        }),
      },
      {
        wrapConstRead: (next) => (f, idx) => ({
          kind: 'bin',
          op: '*',
          left: next(f, idx),
          right: lit(2),
        }),
      },
    ];
    const read = composeReadConst(hooks, base);
    const text = printExpression(read(frame, lit(3)), session.arena);
    expect(text).toContain('+ 1');
    expect(text).toContain('* 2');
    expect(text.indexOf('+ 1')).toBeLessThan(text.indexOf('* 2'));

    const intBase: EmitInt32Binary = () => lit(0);
    const intHooks: RuntimeHooks[] = [
      {
        wrapInt32Binary: (next) => (op, lhs, rhs, ctx) => ({
          kind: 'bin',
          op: '+',
          left: next(op, lhs, rhs, ctx),
          right: lit(1),
        }),
      },
      {
        wrapInt32Binary: (next) => (op, lhs, rhs, ctx) => ({
          kind: 'bin',
          op: '^',
          left: next(op, lhs, rhs, ctx),
          right: lit(2),
        }),
      },
    ];
    const composed = composeInt32Binary(intHooks, intBase, session.context);
    const out = printExpression(composed('ADD_I32', lit(4), lit(5)), session.arena);
    expect(out).toContain('+ 1');
    expect(out).toContain('^ 2');
    expect(out.indexOf('+ 1')).toBeLessThan(out.indexOf('^ 2'));
  });
});

describe('frame lifecycle (V2-3a)', () => {
  function lifecycleText(): { text: string; marks: string[] } {
    const session = createRuntimeBuildSession({ seed: 1 });
    const first = session.arena.fresh('first');
    const second = session.arena.fresh('second');
    const hooks: RuntimeHooks[] = [
      { onFrameRelease: (frame) => [exprStmt(first, frame)] },
      { onFrameRelease: (frame) => [exprStmt(second, frame)] },
    ];
    const release = buildReleaseFunction(hooks, session.context);
    const frames = session.arena.fresh('fs');
    const text = printProgram(
      [
        release.stmt,
        ...buildReleaseFrames({ release: release.sym, frames }, session.context),
      ],
      session.arena,
    );
    return { text, marks: [first, second].map((sym) => session.arena.nameOf(sym)) };
  }

  it('releases every frame exactly once through a single destructive loop', () => {
    const { text, marks } = lifecycleText();
    for (const mark of marks) {
      const escaped = mark.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      expect(text.match(new RegExp(`${escaped}\\(`, 'g'))).toHaveLength(1);
    }
    expect(text.match(/\.pop\(\)/g)).toHaveLength(1);
  });

  it('keeps hook cleanup non-destructive', () => {
    const session = createRuntimeBuildSession({ seed: 2 });
    const frame = session.arena.fresh('f');
    const hook: RuntimeHooks = {
      onFrameRelease: (sym) => [{ kind: 'expr', expr: id(sym) }],
    };
    const statements = buildFrameRelease([hook], frame, session.context);
    expect(statements).toEqual([{ kind: 'expr', expr: id(frame) }]);
    expect(JSON.stringify(statements)).not.toContain('pop');
  });

  it('concatenates frame-enter hooks in plugin order', () => {
    const session = createRuntimeBuildSession({ seed: 3 });
    const frame = session.arena.fresh('f');
    const fnId = lit(9);
    const first = session.arena.fresh('first');
    const second = session.arena.fresh('second');
    const statements = buildFrameEnter(
      [
        { onFrameEnter: (sym) => [exprStmt(first, sym)] },
        { onFrameEnter: (sym) => [exprStmt(second, sym)] },
      ],
      frame,
      fnId,
      session.context,
    );
    expect(statements).toHaveLength(2);
    expect(statements[0]).toEqual(exprStmt(first, frame));
    expect(statements[1]).toEqual(exprStmt(second, frame));
  });
});

describe('public plugin surface (V2-7.3)', () => {
  it('exposes jsAst, codec and built-in features', () => {
    expect(typeof core.jsAst.createRuntimeBuildSession).toBe('function');
    expect(core.codec.HELPER_FNV1A_MIX.id).toBe('fnv1a-mix');
    expect(typeof core.features.chaosCanopyPlugin).toBe('function');
    expect(typeof core.features.dynamicSuperopsPlugin).toBe('function');
  });

  it('forwards custom plugins and pluginOptions through obfuscate', () => {
    let received: unknown;
    let transformed = 0;
    const plugin: FeaturePlugin<unknown> = {
      id: 'test-plugin',
      validateOptions(options) {
        received = options;
      },
      transformGraph(graph) {
        transformed += 1;
        return graph;
      },
    };
    core.obfuscate('out = 1 + 2;', {
      preset: 'fast',
      mode: 'full',
      plugins: [plugin],
      pluginOptions: { 'test-plugin': { enabled: true } },
    });
    expect(received).toEqual({ enabled: true });
    expect(transformed).toBe(1);
  });
});
