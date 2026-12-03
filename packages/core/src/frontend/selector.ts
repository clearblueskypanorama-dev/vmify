import { asNode, asNodes, startOf, type AstNode } from '../ir/ast.js';
import { UnsupportedSyntaxError } from '../ir/lower.js';
import type { BindingInfo, ScopeGraph, ScopeInfo } from '../ir/scope.js';

export interface CapturedOuterBinding {
  readonly name: string;
  readonly assignable: boolean;
}

/** Stub-local identifiers; metadata params use the `_0.._n` pattern. */
export const STUB_LOCAL_RESERVED = ['__a', '__v'] as const;

/** Bindings the inserted runtime introduces at module top level. */
export const TOP_LEVEL_RUNTIME_BINDINGS = ['__vmify_run'] as const;

export interface SelectedTarget {
  readonly kind: 'declaration' | 'expression' | 'arrow';
  readonly name: string;
  readonly isAsync: boolean;
  readonly paramCount: number;
  readonly start: number;
  readonly end: number;
  /** Offset of the function's `BlockStatement` body (for in-place body replacement). */
  readonly bodyStart: number;
  readonly bodyEnd: number;
  /** Standalone compilable module source with `"use vmify"` removed. */
  readonly standaloneSource: string;
  /** Outer lexical bindings bridged through `env`, sorted by name. */
  readonly capturedOuter: readonly CapturedOuterBinding[];
}

function findVmifyDirective(node: AstNode): AstNode | undefined {
  const body = asNode(node.body);
  if (body === undefined || body.type !== 'BlockStatement') return undefined;
  for (const statement of asNodes(body.body)) {
    if (statement.type !== 'ExpressionStatement') break;
    if (typeof statement.directive !== 'string') break;
    if (statement.directive === 'use vmify') return statement;
  }
  return undefined;
}

function collectScopeSubtree(scopes: ScopeGraph, rootScopeId: number): Set<number> {
  const childrenByParent = new Map<number, number[]>();
  for (const scope of scopes.scopes) {
    if (scope.parentId === null) continue;
    const list = childrenByParent.get(scope.parentId) ?? [];
    list.push(scope.id);
    childrenByParent.set(scope.parentId, list);
  }
  const set = new Set<number>([rootScopeId]);
  const stack = [rootScopeId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const child of childrenByParent.get(current) ?? []) {
      if (!set.has(child)) {
        set.add(child);
        stack.push(child);
      }
    }
  }
  return set;
}

function stripDirective(source: string, nodeStart: number, nodeEnd: number, directive: AstNode): string {
  const dirStart = startOf(directive);
  const dirEnd = typeof directive.end === 'number' ? directive.end : dirStart;
  return source.slice(nodeStart, dirStart) + source.slice(dirEnd, nodeEnd);
}

/** Returns `base`, or a deterministic `base_<n>` suffix that is not in `taken`. */
export function pickFreshIdentifier(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let index = 1; ; index++) {
    const candidate = `${base}_${String(index)}`;
    if (!used.has(candidate)) return candidate;
  }
}

function findDirectEval(root: AstNode): AstNode | undefined {
  let found: AstNode | undefined;
  const walk = (node: AstNode): void => {
    if (found !== undefined) return;
    if (node.type === 'CallExpression') {
      const callee = asNode(node.callee);
      if (callee?.type === 'Identifier' && callee.name === 'eval') {
        found = node;
        return;
      }
    }
    for (const value of Object.values(node)) {
      const child = asNode(value);
      if (child !== undefined) {
        walk(child);
        if (found !== undefined) return;
        continue;
      }
      for (const entry of asNodes(value)) {
        walk(entry);
        if (found !== undefined) return;
      }
    }
  };
  walk(root);
  return found;
}

/**
 * Finds all top-most functions marked with the `"use vmify"` directive and
 * collects the outer lexical bindings the VM bridges through `env` (`IR.md`
 * §4.4 and §4.14).
 */
export function selectVmifyTargets(
  source: string,
  program: AstNode,
  scopes: ScopeGraph,
): SelectedTarget[] {
  const bindings = new Map<number, BindingInfo>();
  for (const binding of scopes.bindings) bindings.set(binding.id, binding);
  const scopesById = new Map<number, ScopeInfo>();
  for (const scope of scopes.scopes) scopesById.set(scope.id, scope);

  const selectedNodes: { node: AstNode; directive: AstNode }[] = [];

  const walk = (node: AstNode): void => {
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression'
    ) {
      const directive = findVmifyDirective(node);
      if (directive !== undefined) {
        selectedNodes.push({ node, directive });
        // Nested functions inside a selected target compile inside the same VM module.
        return;
      }
    }
    for (const value of Object.values(node)) {
      const child = asNode(value);
      if (child !== undefined) {
        walk(child);
        continue;
      }
      for (const entry of asNodes(value)) walk(entry);
    }
  };
  walk(program);

  const targets: SelectedTarget[] = [];
  for (const { node, directive } of selectedNodes) {
    const fnStart = startOf(node);
    const fnEnd = typeof node.end === 'number' ? node.end : fnStart;
    const body = asNode(node.body)!;
    const bodyStart = startOf(body);
    const bodyEnd = typeof body.end === 'number' ? body.end : bodyStart;

    const fnScope = scopes.scopes.find(
      (entry) => entry.kind === 'function' && entry.start === fnStart,
    );
    if (fnScope === undefined) {
      throw new UnsupportedSyntaxError(node.type, fnStart, 'missing scope for "use vmify" target');
    }
    const fnInfo = scopes.functions.find((entry) => entry.scopeId === fnScope.id);
    if (fnInfo === undefined) {
      throw new UnsupportedSyntaxError(node.type, fnStart, 'missing function info for "use vmify" target');
    }
    if (fnInfo.isGenerator) {
      throw new UnsupportedSyntaxError(node.type, fnStart, 'generator functions are not supported in Phase 1');
    }

    for (const diagnostic of scopes.diagnostics) {
      if (diagnostic.code !== 'unsupported-with') continue;
      if (diagnostic.start <= fnStart && diagnostic.end >= fnEnd) {
        throw new UnsupportedSyntaxError(
          'WithStatement',
          diagnostic.start,
          '"use vmify" targets cannot be nested inside a with statement',
        );
      }
    }
    const directEval = findDirectEval(node);
    if (directEval !== undefined) {
      throw new UnsupportedSyntaxError(
        'CallExpression',
        startOf(directEval),
        'direct eval inside a "use vmify" target is not supported',
      );
    }

    const subtree = collectScopeSubtree(scopes, fnScope.id);
    const nameScope = scopes.scopes.find(
      (entry) => entry.kind === 'function-name' && entry.start === fnStart,
    );
    if (nameScope !== undefined) subtree.add(nameScope.id);

    const idNode = asNode(node.id);
    const name = idNode !== undefined ? String(idNode.name) : '';
    const ownDeclBinding =
      node.type === 'FunctionDeclaration' && name !== ''
        ? scopes.bindings.find(
            (b) => b.scopeId === fnScope.parentId && b.name === name && b.kind === 'function',
          )
        : undefined;

    const outerCaptured = new Map<string, boolean>();
    const isArrowTarget = node.type === 'ArrowFunctionExpression';
    let readsOuterArguments = false;
    for (const ref of scopes.references) {
      if (!subtree.has(ref.scopeId)) continue;
      if (ref.bindingId === null) {
        if (isArrowTarget && ref.name === 'arguments') readsOuterArguments = true;
        continue;
      }
      const binding = bindings.get(ref.bindingId);
      if (binding === undefined) continue;
      if (subtree.has(binding.scopeId)) continue;

      // Self-recursion on a FunctionDeclaration reuses the VM function itself, but
      // reassigning its name would only update the standalone copy.
      if (ownDeclBinding !== undefined && binding.id === ownDeclBinding.id) {
        if (ref.isWrite) {
          throw new UnsupportedSyntaxError(
            'AssignmentExpression',
            ref.start,
            `writing to the "use vmify" function's own declaration binding "${binding.name}" is not supported`,
          );
        }
        continue;
      }

      if (isArrowTarget && binding.name === 'arguments') readsOuterArguments = true;
      const bindingScope = scopesById.get(binding.scopeId);
      const readOnly =
        binding.kind === 'const' ||
        binding.kind === 'import' ||
        (binding.kind === 'arguments' && bindingScope?.strict === true) ||
        bindingScope?.kind === 'function-name' ||
        bindingScope?.kind === 'class';
      const assignable = !readOnly;
      const existing = outerCaptured.get(binding.name);
      if (existing === undefined || !assignable) outerCaptured.set(binding.name, assignable);
    }

    const stripped = stripDirective(source, fnStart, fnEnd, directive);
    const kind: SelectedTarget['kind'] =
      node.type === 'FunctionDeclaration'
        ? 'declaration'
        : node.type === 'ArrowFunctionExpression'
          ? 'arrow'
          : 'expression';

    const capturedOuter = [...outerCaptured.entries()]
      .map(([capturedName, assignable]) => ({ name: capturedName, assignable }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const capturedNames = capturedOuter.map((entry) => entry.name);
    const factoryName = pickFreshIdentifier('__vmify_factory', capturedNames);
    // `arguments` inside an arrow target must stay unresolved so it reaches `env`;
    // a function factory would bind it to the factory's own (empty) arguments.
    const capturesOuterArguments = isArrowTarget && readsOuterArguments;

    let standaloneSource: string;
    if (kind === 'declaration') {
      // `export default function () {}` has no id; give it a synthetic name for standalone parsing.
      const entryName = name === '' ? pickFreshIdentifier('__vmify_entry', capturedNames) : name;
      const declSrc =
        name === ''
          ? stripped.replace(/^(async\s+)?function\b/, `$1function ${entryName}`)
          : stripped;
      standaloneSource = `function ${factoryName}() { ${declSrc} return ${entryName}; }`;
    } else if (capturesOuterArguments) {
      standaloneSource = `const ${factoryName} = () => (${stripped});`;
    } else {
      standaloneSource = `function ${factoryName}() { return (${stripped}); }`;
    }

    targets.push({
      kind,
      name,
      isAsync: fnInfo.isAsync,
      paramCount: fnInfo.paramCount,
      start: fnStart,
      end: fnEnd,
      bodyStart,
      bodyEnd,
      standaloneSource,
      capturedOuter,
    });
  }

  return targets;
}
