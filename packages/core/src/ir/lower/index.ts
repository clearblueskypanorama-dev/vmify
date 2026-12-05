import { asNode, asNodes, startOf, type AstNode } from '../ast.js';
import type { FunctionIR } from '../types.js';
import { analyzeScopes, type BindingInfo, type ReferenceInfo } from '../scope.js';
import { lowerCall, lowerNew } from './calls.js';
import { lowerClass } from './classes.js';
import {
  LowerContext,
  ModuleBuilder,
  UnsupportedSyntaxError,
  type LowerDispatch,
  type LowerOptions,
  type LoweredProgram,
} from './context.js';
import { lowerExpression } from './expressions.js';
import { appendIterable, lowerForOf, lowerIteratorClose } from './iterators.js';
import { lowerAssignmentPattern, lowerPattern, lowerVariableDeclaration } from './patterns.js';
import { lowerStatement, lowerStatements } from './statements.js';

export { UnsupportedSyntaxError, type LowerOptions, type LoweredProgram } from './context.js';

const DISPATCH: LowerDispatch = {
  lowerStatement,
  lowerStatements,
  lowerExpression,
  lowerPattern,
  lowerAssignmentPattern,
  lowerVariableDeclaration,
  lowerForOf,
  lowerIteratorClose,
  appendIterable,
  lowerClass,
  lowerCall,
  lowerNew,
};

/**
 * True when the module body itself awaits, which makes the entry function
 * async. Function bodies own their awaits and are skipped.
 */
function containsTopLevelAwait(node: AstNode): boolean {
  switch (node.type) {
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      return false;
    case 'AwaitExpression':
      return true;
    case 'ForOfStatement':
      if (node.await === true) return true;
      break;
    default:
      break;
  }
  for (const value of Object.values(node)) {
    const child = asNode(value);
    if (child !== undefined) {
      if (containsTopLevelAwait(child)) return true;
      continue;
    }
    for (const entry of asNodes(value)) {
      if (containsTopLevelAwait(entry)) return true;
    }
  }
  return false;
}

function collectFunctions(node: AstNode, out: AstNode[]): void {
  if (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  ) {
    out.push(node);
  }
  for (const value of Object.values(node)) {
    const child = asNode(value);
    if (child !== undefined) {
      collectFunctions(child, out);
      continue;
    }
    for (const entry of asNodes(value)) collectFunctions(entry, out);
  }
}

/** Records the `value` nodes of class methods; only those have a class home. */
function collectClassMethodValues(node: AstNode, out: Set<number>): void {
  if (node.type === 'ClassBody') {
    for (const member of asNodes(node.body)) {
      if (member.type !== 'MethodDefinition') continue;
      const value = asNode(member.value);
      if (value !== undefined) out.add(startOf(value));
    }
  }
  for (const value of Object.values(node)) {
    const child = asNode(value);
    if (child !== undefined) {
      collectClassMethodValues(child, out);
      continue;
    }
    for (const entry of asNodes(value)) collectClassMethodValues(entry, out);
  }
}

/**
 * Unreachable function 0 for selective modules. Keeping the slot preserves
 * contiguous ids (`CALL_DIRECT` indexes `functions` directly).
 */
function emptyEntryFunction(): FunctionIR {
  return {
    id: 0,
    name: '<module>',
    strict: true,
    isAsync: false,
    isArrow: false,
    usesArguments: false,
    isMappedArguments: false,
    paramCount: 0,
    totalParams: 0,
    localCount: 1,
    capturedCells: [],
    blocks: [
      {
        id: 0,
        loopDepth: 0,
        isHotLoop: false,
        ops: [{ op: 'LOAD_UNINIT', dst: 0 }],
        terminator: { op: 'RET', valSlot: 0 },
      },
    ],
    exceptions: [],
  };
}

/**
 * `V2-2` selective forest: targets plus every function nested inside one.
 * Sibling and enclosing functions stay native.
 */
function collectIncludedFunctionStarts(
  root: AstNode,
  targets: ReadonlySet<number>,
): Set<number> {
  const included = new Set<number>();
  const walk = (node: AstNode, inside: boolean): void => {
    const isFunction =
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression';
    const next = inside || (isFunction && targets.has(startOf(node)));
    if (isFunction && next) included.add(startOf(node));
    for (const value of Object.values(node)) {
      const child = asNode(value);
      if (child !== undefined) {
        walk(child, next);
        continue;
      }
      for (const entry of asNodes(value)) walk(entry, next);
    }
  };
  walk(root, false);
  return included;
}

/** The binding a function uses for its own name, if it has one. */
function selfBindingOf(
  scopes: import('../scope.js').ScopeGraph,
  node: AstNode,
): BindingInfo | undefined {
  const start = startOf(node);
  const id = asNode(node.id);
  if (node.type === 'FunctionDeclaration') {
    const name = id?.name;
    if (name === undefined) return undefined;
    const fnScope = scopes.scopes.find(
      (scope) => scope.kind === 'function' && scope.start === start,
    );
    if (fnScope === undefined) return undefined;
    return scopes.bindings.find(
      (binding) =>
        binding.scopeId === fnScope.parentId &&
        binding.name === String(name) &&
        binding.kind === 'function',
    );
  }
  const nameScope = scopes.scopes.find(
    (scope) => scope.kind === 'function-name' && scope.start === start,
  );
  if (nameScope === undefined) return undefined;
  return scopes.bindings.find((binding) => binding.scopeId === nameScope.id);
}

/**
 * AST to `FunctionIR` for the v0 subset.
 *
 * Only module source is accepted: module top-level bindings are module-scoped,
 * so mapping them to frame slots is correct.
 */
export function lowerProgram(program: unknown, options: LowerOptions = {}): LoweredProgram {
  const root = asNode(program);
  if (root === undefined || root.type !== 'Program') {
    throw new TypeError('lowerProgram expects a Program node');
  }
  const sourceType = options.sourceType ?? 'module';
  if (sourceType !== 'module') {
    throw new UnsupportedSyntaxError('Program', 0, 'only module mode is supported in v0');
  }

  const scopes = analyzeScopes(root, { sourceType });
  const references = new Map<number, ReferenceInfo>();
  for (const reference of scopes.references) references.set(reference.start, reference);
  const bindings = new Map<number, BindingInfo>();
  for (const binding of scopes.bindings) bindings.set(binding.id, binding);

  const module = new ModuleBuilder();
  const statements = asNodes(root.body);
  const selective = options.targetStarts !== undefined;
  const targetStarts = options.targetStarts ?? [];
  const includedStarts = selective
    ? collectIncludedFunctionStarts(root, new Set(targetStarts))
    : undefined;

  // Function ids first: calls and function values need the target id before
  // bodies are lowered. Declarations, expressions and arrows share the table.
  const collectedFunctions: AstNode[] = [];
  collectFunctions(root, collectedFunctions);
  const functionNodes =
    includedStarts === undefined
      ? collectedFunctions
      : collectedFunctions.filter((node) => includedStarts.has(startOf(node)));
  const methodValueStarts = new Set<number>();
  collectClassMethodValues(root, methodValueStarts);
  const functions: { node: AstNode; fnId: number }[] = [];
  functionNodes.forEach((node, index) => {
    const fnId = index + 1;
    functions.push({ node, fnId });
    module.functionIdByStart.set(startOf(node), fnId);

    if (node.type !== 'FunctionDeclaration') return;

    const id = asNode(node.id);
    if (id === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'anonymous function declaration');
    }
    const innerScope = scopes.scopes.find(
      (entry) => entry.kind === 'function' && entry.start === startOf(node),
    );
    if (innerScope === undefined || innerScope.parentId === null) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing function scope');
    }
    const binding = scopes.bindings.find(
      (entry) =>
        entry.scopeId === innerScope.parentId &&
        entry.name === String(id.name) &&
        entry.kind === 'function',
    );
    if (binding === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing function binding');
    }
    module.functionIdByBinding.set(binding.id, fnId);
    const assigned = scopes.references.some(
      (reference) => reference.bindingId === binding.id && reference.isWrite,
    );
    if (assigned) module.reassignedBindings.add(binding.id);
  });

  // Map scope-graph function ids to lowering function ids, then propagate captures
  // down the function chain so every intermediate frame carries the cell.
  const lowerIdByScopeFn = new Map<number, number>();
  for (const entry of functions) {
    const innerScope = scopes.scopes.find(
      (scope) => scope.kind === 'function' && scope.start === startOf(entry.node),
    );
    const info = scopes.functions.find((scopeFn) => scopeFn.scopeId === innerScope?.id);
    if (innerScope !== undefined && info !== undefined) {
      lowerIdByScopeFn.set(info.id, entry.fnId);
    }
  }
  const parentLower = new Map<number, number>([[0, -1]]);
  for (const [scopeFnId, lowerId] of lowerIdByScopeFn) {
    const info = scopes.functions.find((entry) => entry.id === scopeFnId);
    const parentFn = info?.parentFunctionId ?? null;
    parentLower.set(lowerId, parentFn === null ? 0 : (lowerIdByScopeFn.get(parentFn) ?? 0));
  }
  const isDescendantOf = (fnId: number, owner: number): boolean => {
    let current = fnId;
    while (current !== -1) {
      if (current === owner) return true;
      current = parentLower.get(current) ?? -1;
    }
    return false;
  };
  const functionNodeByLowerId = new Map<number, AstNode>();
  for (const entry of functions) functionNodeByLowerId.set(entry.fnId, entry.node);

  // `V2-2` selective forest: classify bindings that live outside it as globals,
  // then give each target its own-name cell so recursion stays inside the frame.
  const includedScopeFnIds = new Set<number>();
  if (selective) {
    for (const entry of functions) {
      const innerScope = scopes.scopes.find(
        (scope) => scope.kind === 'function' && scope.start === startOf(entry.node),
      );
      const info = scopes.functions.find((scopeFn) => scopeFn.scopeId === innerScope?.id);
      if (info !== undefined) includedScopeFnIds.add(info.id);
    }
    for (const start of targetStarts) {
      const node = functionNodeByLowerId.get(module.functionIdByStart.get(start) ?? -1);
      const fnId = module.functionIdByStart.get(start);
      if (node === undefined || fnId === undefined) continue;
      const binding = selfBindingOf(scopes, node);
      if (binding !== undefined) module.selfBindings.set(fnId, binding.id);
    }
  }
  const outerBindings = new Set<number>();
  if (selective) {
    for (const binding of scopes.bindings) {
      const owner = scopes.scopes[binding.scopeId]?.functionId ?? null;
      if (owner === null || !includedScopeFnIds.has(owner)) outerBindings.add(binding.id);
    }
    for (const bindingId of module.selfBindings.values()) outerBindings.delete(bindingId);
  }
  const selfOwnerByBinding = new Map<number, number>();
  for (const [fnId, bindingId] of module.selfBindings) selfOwnerByBinding.set(bindingId, fnId);

  const addCaptured = (fnId: number, bindingId: number): void => {
    const list = module.capturedByFunction.get(fnId) ?? [];
    if (!list.includes(bindingId)) list.push(bindingId);
    module.capturedByFunction.set(fnId, list);
  };
  for (const reference of scopes.references) {
    if (reference.bindingId === null) continue;
    const binding = bindings.get(reference.bindingId);
    if (binding === undefined) continue;
    if (outerBindings.has(binding.id)) continue;
    const selfOwner = selfOwnerByBinding.get(binding.id);
    const declFnScope = scopes.scopes[binding.scopeId]?.functionId ?? null;
    const declLower =
      selfOwner ?? (declFnScope === null ? 0 : (lowerIdByScopeFn.get(declFnScope) ?? 0));
    const refLower = reference.functionId === null ? 0 : (lowerIdByScopeFn.get(reference.functionId) ?? 0);
    if (refLower === 0) continue;
    // A target's own-name cell only exists inside that target's subtree. A
    // sibling target must read the name through the live env bridge instead of
    // capturing a cell it never initialized.
    if (selfOwner !== undefined && !isDescendantOf(refLower, selfOwner)) continue;
    let current = refLower;
    while (current !== declLower && current !== -1) {
      addCaptured(current, binding.id);
      current = parentLower.get(current) ?? -1;
    }
  }
  for (const list of module.capturedByFunction.values()) list.sort((left, right) => left - right);
  for (const list of module.capturedByFunction.values()) {
    for (const bindingId of list) {
      const binding = bindings.get(bindingId);
      if (binding === undefined) continue;
      if (outerBindings.has(bindingId)) continue;
      const selfOwner = selfOwnerByBinding.get(bindingId);
      const declFnScope = scopes.scopes[binding.scopeId]?.functionId ?? null;
      const declLower =
        selfOwner ?? (declFnScope === null ? 0 : (lowerIdByScopeFn.get(declFnScope) ?? 0));
      const set = module.cellBindings.get(declLower) ?? new Set<number>();
      set.add(bindingId);
      module.cellBindings.set(declLower, set);
    }
  }
  for (const [fnId, bindingId] of module.selfBindings) {
    const set = module.cellBindings.get(fnId) ?? new Set<number>();
    set.add(bindingId);
    module.cellBindings.set(fnId, set);
  }

  const superAllowed = new Map<number, boolean>();
  // `super` resolves against a class method's home object. Object-literal
  // methods have their own home and are not modeled, so reject them instead of
  // silently using the enclosing class's home.
  const canUseSuper = (fnId: number): boolean => {
    const cached = superAllowed.get(fnId);
    if (cached !== undefined) return cached;
    const node = functionNodeByLowerId.get(fnId);
    let allowed = false;
    if (node !== undefined) {
      if (methodValueStarts.has(startOf(node))) {
        allowed = true;
      } else if (node.type === 'ArrowFunctionExpression') {
        const parent = parentLower.get(fnId) ?? 0;
        allowed = parent !== 0 && canUseSuper(parent);
      }
    }
    superAllowed.set(fnId, allowed);
    return allowed;
  };

  // Entry function keeps id 0. Selective output has no module frame: stubs call
  // the target entries directly, so 0 is an unreachable placeholder that keeps
  // function ids contiguous.
  module.functions.push(
    selective
      ? emptyEntryFunction()
      : new LowerContext(
          module,
          scopes,
          references,
          bindings,
          0,
          0,
          module.capturedByFunction.get(0) ?? [],
          DISPATCH,
        ).build('<module>', true, 0, 0, statements, containsTopLevelAwait(root)),
  );

  for (const entry of functions) {
    const functionScope = scopes.scopes.find(
      (scope) => scope.kind === 'function' && scope.start === startOf(entry.node),
    );
    if (functionScope === undefined) {
      throw new UnsupportedSyntaxError(entry.node.type, startOf(entry.node), 'missing function scope');
    }
    const info = scopes.functions.find((scopeFn) => scopeFn.scopeId === functionScope.id);
    if (info === undefined) {
      throw new UnsupportedSyntaxError(entry.node.type, startOf(entry.node), 'missing function info');
    }
    if (info.usesSuper && !canUseSuper(entry.fnId)) {
      throw new UnsupportedSyntaxError(
        entry.node.type,
        startOf(entry.node),
        'super outside a class method',
      );
    }
    const body = asNode(entry.node.body);
    const isBlock = body?.type === 'BlockStatement';
    const bodyStatements = isBlock ? asNodes(body.body) : [];
    const bodyExpression = body !== undefined && !isBlock ? body : undefined;
    const isArrow = entry.node.type === 'ArrowFunctionExpression';
    module.functions.push(
      new LowerContext(
        module,
        scopes,
        references,
        bindings,
        functionScope.id,
        entry.fnId,
        module.capturedByFunction.get(entry.fnId) ?? [],
        DISPATCH,
        outerBindings,
        module.selfBindings.get(entry.fnId),
      ).build(
        String(asNode(entry.node.id)?.name ?? (isArrow ? '<arrow>' : 'anonymous')),
        info.strict,
        info.totalParams,
        info.paramCount,
        bodyStatements,
        info.isAsync,
        isArrow,
        bodyExpression,
        asNodes(entry.node.params),
        info.usesArguments,
        info.isMappedArguments,
      ),
    );
  }

  const entries = selective
    ? targetStarts.map((start, index) => {
        const fnId = module.functionIdByStart.get(start);
        if (fnId === undefined) {
          throw new UnsupportedSyntaxError('Program', start, 'target function was not lowered');
        }
        return { key: `target:${String(index)}`, fnId };
      })
    : undefined;

  return {
    module: {
      sourceType: selective ? 'module' : scopes.sourceType,
      strict: selective ? true : scopes.strict,
      constants: module.constants,
      functions: module.functions,
      ...(entries === undefined ? {} : { entries }),
    },
    scopes,
  };
}
