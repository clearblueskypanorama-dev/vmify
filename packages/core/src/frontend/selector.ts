import { asNode, asNodes, startOf, type AstNode } from '../ir/ast.js';
import { UnsupportedSyntaxError } from '../ir/lower.js';
import type { BindingInfo, ScopeGraph } from '../ir/scope.js';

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
  /** Read-only outer lexical names captured from enclosing native scopes. */
  readonly capturedOuterNames: readonly string[];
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

/**
 * Finds all top-most functions marked with the `"use vmify"` directive and
 * validates Phase 1's read-only outer native capture rule (`IR.md` §4.4).
 */
export function selectVmifyTargets(
  source: string,
  program: AstNode,
  scopes: ScopeGraph,
): SelectedTarget[] {
  const bindings = new Map<number, BindingInfo>();
  for (const binding of scopes.bindings) bindings.set(binding.id, binding);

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

    const outerCaptured = new Set<string>();
    for (const ref of scopes.references) {
      if (!subtree.has(ref.scopeId)) continue;
      if (ref.bindingId === null) continue;
      const binding = bindings.get(ref.bindingId);
      if (binding === undefined) continue;
      if (subtree.has(binding.scopeId)) continue;

      if (ref.isWrite) {
        throw new UnsupportedSyntaxError(
          'AssignmentExpression',
          ref.start,
          `writing to outer native binding "${binding.name}" from a selective "use vmify" function requires Phase 2 bidirectional closure boxing (or mode: 'full')`,
        );
      }
      // Self-recursion on a FunctionDeclaration stays inside the VM function itself.
      if (ownDeclBinding !== undefined && binding.id === ownDeclBinding.id) continue;
      outerCaptured.add(binding.name);
    }

    const stripped = stripDirective(source, fnStart, fnEnd, directive);
    const kind: SelectedTarget['kind'] =
      node.type === 'FunctionDeclaration'
        ? 'declaration'
        : node.type === 'ArrowFunctionExpression'
          ? 'arrow'
          : 'expression';

    let standaloneSource: string;
    if (kind === 'declaration') {
      // `export default function () {}` has no id; give it a synthetic name for standalone parsing.
      const declSrc =
        name === ''
          ? stripped.replace(/^(async\s+)?function\b/, '$1function __vmify_entry')
          : stripped;
      const declName = name === '' ? '__vmify_entry' : name;
      standaloneSource = `function __vmify_factory() { ${declSrc} return ${declName}; }`;
    } else {
      standaloneSource = `function __vmify_factory() { return (${stripped}); }`;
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
      capturedOuterNames: [...outerCaptured].sort(),
    });
  }

  return targets;
}
