/**
 * Scope, binding and capture analysis over the `oxc-parser` AST.
 *
 * `oxc-parser` exposes no scope or symbol metadata (see docs/PHASE0_SPIKE.md), so
 * this pass builds the scope graph the lowering stage needs: which binding each
 * identifier resolves to, whether references cross a function boundary (closure
 * capture), and which functions own `this` / `arguments` / `new.target`.
 *
 * Traversal notes:
 * - One walk creates scopes, bindings and unresolved references; resolution runs
 *   afterwards so hoisting (a reference before its `var`) works without a second
 *   traversal.
 * - TDZ is recorded as a binding flag only. Deciding where to emit `CHECK_TDZ`
 *   needs statement ordering and belongs to lowering.
 */

export type ScopeKind = 'global' | 'function' | 'function-name' | 'block' | 'catch' | 'class';

export type BindingKind =
  | 'var'
  | 'let'
  | 'const'
  | 'function'
  | 'class'
  | 'param'
  | 'catch'
  | 'import'
  | 'arguments';

export interface ScopeInfo {
  id: number;
  kind: ScopeKind;
  parentId: number | null;
  functionId: number | null;
  strict: boolean;
  /** Source offset of the node that opened this scope; -1 for the global scope. */
  start: number;
}

export interface BindingInfo {
  id: number;
  name: string;
  kind: BindingKind;
  scopeId: number;
  /** `let`/`const`/`class` bindings that start in the temporal dead zone. */
  tdz: boolean;
  /** `for (let ...)` head binding captured by a nested function. */
  perIteration: boolean;
  referenceIds: number[];
}

export interface ReferenceInfo {
  id: number;
  name: string;
  scopeId: number;
  functionId: number | null;
  bindingId: number | null;
  isWrite: boolean;
  start: number;
  end: number;
}

export interface FunctionInfo {
  id: number;
  scopeId: number;
  parentFunctionId: number | null;
  strict: boolean;
  isArrow: boolean;
  isAsync: boolean;
  isGenerator: boolean;
  usesThis: boolean;
  usesArguments: boolean;
  usesNewTarget: boolean;
  usesSuper: boolean;
  /** Params before the first default/rest (the value of `fn.length`). */
  paramCount: number;
  totalParams: number;
  /** Sloppy mode with only simple identifier parameters. */
  isMappedArguments: boolean;
}

export interface ScopeDiagnostic {
  code: 'unsupported-super' | 'unsupported-with' | 'unsupported-import-meta' | 'no-new-target';
  message: string;
  start: number;
}

export interface ScopeGraph {
  sourceType: 'module' | 'script';
  strict: boolean;
  scopes: ScopeInfo[];
  bindings: BindingInfo[];
  references: ReferenceInfo[];
  functions: FunctionInfo[];
  diagnostics: ScopeDiagnostic[];
}

export interface AnalyzeOptions {
  sourceType?: 'module' | 'script';
}

type AstNode = { type: string } & Record<string, unknown>;

function asNode(value: unknown): AstNode | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as { type?: unknown };
  return typeof candidate.type === 'string' ? (value as AstNode) : undefined;
}

function asNodes(value: unknown): AstNode[] {
  if (!Array.isArray(value)) return [];
  const nodes: AstNode[] = [];
  for (const entry of value) {
    const node = asNode(entry);
    if (node !== undefined) nodes.push(node);
  }
  return nodes;
}

function hasUseStrict(body: AstNode | undefined): boolean {
  if (body === undefined) return false;
  for (const statement of asNodes(body.body)) {
    if (statement.type !== 'ExpressionStatement') break;
    if (typeof statement.directive !== 'string') break;
    if (statement.directive === 'use strict') return true;
  }
  return false;
}

class ScopeBuilder {
  readonly scopes: ScopeInfo[] = [];
  readonly bindings: BindingInfo[] = [];
  readonly references: ReferenceInfo[] = [];
  readonly functions: FunctionInfo[] = [];
  readonly diagnostics: ScopeDiagnostic[] = [];

  private readonly forHeadBindings = new Set<number>();
  private currentFunctionId: number | null = null;

  constructor(private readonly sourceType: 'module' | 'script') {}

  build(program: AstNode): ScopeGraph {
    const strict = this.sourceType === 'module' || hasUseStrict(program);
    const globalScope = this.createScope('global', null, null, strict);
    for (const statement of asNodes(program.body)) {
      this.visit(statement, globalScope);
    }
    this.resolve();
    return {
      sourceType: this.sourceType,
      strict,
      scopes: this.scopes,
      bindings: this.bindings,
      references: this.references,
      functions: this.functions,
      diagnostics: this.diagnostics,
    };
  }

  private createScope(
    kind: ScopeKind,
    parentId: number | null,
    functionId: number | null,
    strict: boolean,
    start = -1,
  ): number {
    const id = this.scopes.length;
    this.scopes.push({ id, kind, parentId, functionId, strict, start });
    return id;
  }

  private declare(
    scopeId: number,
    name: string,
    kind: BindingKind,
    options: { tdz?: boolean; forHead?: boolean } = {},
  ): number {
    const existing = this.bindings.find(
      (binding) => binding.scopeId === scopeId && binding.name === name,
    );
    if (existing !== undefined) {
      if (existing.kind === 'var' && kind === 'function') existing.kind = 'function';
      if (options.forHead === true) this.forHeadBindings.add(existing.id);
      return existing.id;
    }
    const id = this.bindings.length;
    this.bindings.push({
      id,
      name,
      kind,
      scopeId,
      tdz: options.tdz ?? false,
      perIteration: false,
      referenceIds: [],
    });
    if (options.forHead === true) this.forHeadBindings.add(id);
    return id;
  }

  private varScope(scopeId: number): number {
    let current = scopeId;
    for (;;) {
      const scope = this.scopes[current]!;
      if (scope.kind === 'function' || scope.kind === 'global') return current;
      if (scope.parentId === null) return current;
      current = scope.parentId;
    }
  }

  private addReference(node: AstNode, scopeId: number, isWrite: boolean): void {
    const name = typeof node.name === 'string' ? node.name : '';
    if (name.length === 0) return;
    this.references.push({
      id: this.references.length,
      name,
      scopeId,
      functionId: this.scopes[scopeId]!.functionId,
      bindingId: null,
      isWrite,
      start: typeof node.start === 'number' ? node.start : 0,
      end: typeof node.end === 'number' ? node.end : 0,
    });
  }

  private currentScope(scopeId: number): ScopeInfo {
    const scope = this.scopes[scopeId];
    if (scope === undefined) throw new RangeError(`Unknown scope ${String(scopeId)}`);
    return scope;
  }

  private visit(node: AstNode, scopeId: number): void {
    switch (node.type) {
      case 'BlockStatement': {
        const blockScope = this.createScope(
          'block',
          scopeId,
          this.currentScope(scopeId).functionId,
          this.currentScope(scopeId).strict,
          typeof node.start === 'number' ? node.start : -1,
        );
        for (const statement of asNodes(node.body)) this.visit(statement, blockScope);
        return;
      }
      case 'VariableDeclaration':
        this.visitVariableDeclaration(node, scopeId);
        return;
      case 'FunctionDeclaration': {
        const id = asNode(node.id);
        if (id !== null && id !== undefined) this.declare(scopeId, String(id.name), 'function');
        this.enterFunction(node, scopeId, false);
        return;
      }
      case 'FunctionExpression':
        this.enterFunction(node, scopeId, false);
        return;
      case 'ArrowFunctionExpression':
        this.enterFunction(node, scopeId, true);
        return;
      case 'ClassDeclaration': {
        const id = asNode(node.id);
        if (id !== undefined) this.declare(scopeId, String(id.name), 'class', { tdz: true });
        this.visitClass(node, scopeId);
        return;
      }
      case 'ClassExpression':
        this.visitClass(node, scopeId);
        return;
      case 'ForStatement': {
        const head = this.visitForHead(node.init, scopeId, typeof node.start === 'number' ? node.start : -1);
        this.visitChildren(node, head, ['init']);
        return;
      }
      case 'ForInStatement':
      case 'ForOfStatement': {
        const right = asNode(node.right);
        if (right !== undefined) this.visit(right, scopeId);
        const head = this.visitForHead(node.left, scopeId, typeof node.start === 'number' ? node.start : -1);
        const body = asNode(node.body);
        if (body !== undefined) this.visit(body, head);
        return;
      }
      case 'SwitchStatement': {
        const discriminant = asNode(node.discriminant);
        if (discriminant !== undefined) this.visit(discriminant, scopeId);
        // The case bodies share one block scope; the discriminant is outside it.
        const switchScope = this.createScope(
          'block',
          scopeId,
          this.currentScope(scopeId).functionId,
          this.currentScope(scopeId).strict,
          typeof node.start === 'number' ? node.start : -1,
        );
        for (const switchCase of asNodes(node.cases)) this.visit(switchCase, switchScope);
        return;
      }
      case 'CatchClause': {
        const catchScope = this.createScope(
          'catch',
          scopeId,
          this.currentScope(scopeId).functionId,
          this.currentScope(scopeId).strict,
          typeof node.start === 'number' ? node.start : -1,
        );
        const param = asNode(node.param);
        if (param !== undefined) this.declarePattern(param, catchScope, 'catch');
        const body = asNode(node.body);
        if (body !== undefined) this.visit(body, catchScope);
        return;
      }
      case 'ImportDeclaration': {
        for (const specifier of asNodes(node.specifiers)) {
          const local = asNode(specifier.local);
          if (local !== undefined) this.declare(scopeId, String(local.name), 'import');
        }
        return;
      }
      case 'ExportNamedDeclaration': {
        const declaration = asNode(node.declaration);
        if (declaration !== undefined) this.visit(declaration, scopeId);
        for (const specifier of asNodes(node.specifiers)) {
          const local = asNode(specifier.local);
          if (local !== undefined) this.addReference(local, scopeId, false);
        }
        return;
      }
      case 'ExportDefaultDeclaration':
      case 'ExportAllDeclaration': {
        const declaration = asNode(node.declaration);
        if (declaration !== undefined) this.visit(declaration, scopeId);
        return;
      }
      case 'Identifier':
        this.addReference(node, scopeId, false);
        return;
      case 'MemberExpression': {
        const object = asNode(node.object);
        if (object !== undefined) this.visit(object, scopeId);
        if (node.computed === true) {
          const property = asNode(node.property);
          if (property !== undefined) this.visit(property, scopeId);
        }
        return;
      }
      case 'Property':
      case 'PropertyDefinition':
      case 'MethodDefinition': {
        if (node.computed === true) {
          const key = asNode(node.key);
          if (key !== undefined) this.visit(key, scopeId);
        }
        const value = asNode(node.value);
        if (value !== undefined) this.visit(value, scopeId);
        return;
      }
      case 'LabeledStatement': {
        const body = asNode(node.body);
        if (body !== undefined) this.visit(body, scopeId);
        return;
      }
      case 'BreakStatement':
      case 'ContinueStatement':
        return;
      case 'AssignmentExpression': {
        this.visitAssignmentTarget(node.left, scopeId);
        const right = asNode(node.right);
        if (right !== undefined) this.visit(right, scopeId);
        return;
      }
      case 'UpdateExpression': {
        this.visitAssignmentTarget(node.argument, scopeId);
        return;
      }
      case 'ThisExpression':
        this.markFunction(scopeId, (fn) => {
          fn.usesThis = true;
        });
        return;
      case 'MetaProperty': {
        const meta = asNode(node.meta);
        const property = asNode(node.property);
        if (meta?.name === 'new' && property?.name === 'target') {
          const marked = this.markFunction(scopeId, (fn) => {
            fn.usesNewTarget = true;
          });
          if (!marked) {
            this.diagnostics.push({
              code: 'no-new-target',
              message: 'new.target outside a function',
              start: typeof node.start === 'number' ? node.start : 0,
            });
          }
          return;
        }
        this.diagnostics.push({
          code: 'unsupported-import-meta',
          message: 'import.meta is not modeled by the scope pass',
          start: typeof node.start === 'number' ? node.start : 0,
        });
        return;
      }
      case 'Super':
        this.markFunction(scopeId, (fn) => {
          fn.usesSuper = true;
        });
        this.diagnostics.push({
          code: 'unsupported-super',
          message: 'super is not modeled by the scope pass',
          start: typeof node.start === 'number' ? node.start : 0,
        });
        return;
      case 'WithStatement': {
        this.diagnostics.push({
          code: 'unsupported-with',
          message: 'with-statement makes static scope resolution unsound',
          start: typeof node.start === 'number' ? node.start : 0,
        });
        this.visitChildren(node, scopeId);
        return;
      }
      default:
        this.visitChildren(node, scopeId);
    }
  }

  private visitChildren(
    node: AstNode,
    scopeId: number,
    skip: readonly string[] = [],
  ): void {
    for (const [key, value] of Object.entries(node)) {
      if (skip.includes(key) || key === 'type' || key === 'start' || key === 'end') continue;
      const child = asNode(value);
      if (child !== undefined) {
        this.visit(child, scopeId);
        continue;
      }
      for (const entry of asNodes(value)) this.visit(entry, scopeId);
    }
  }

  private visitVariableDeclaration(node: AstNode, scopeId: number): void {
    const kind = node.kind === 'var' || node.kind === 'let' || node.kind === 'const' ? node.kind : 'var';
    const targetScope = kind === 'var' ? this.varScope(scopeId) : scopeId;
    for (const declarator of asNodes(node.declarations)) {
      const id = asNode(declarator.id);
      if (id !== undefined) this.declarePattern(id, targetScope, kind);
      const init = asNode(declarator.init);
      if (init !== undefined) this.visit(init, scopeId);
    }
  }

  private visitForHead(head: unknown, scopeId: number, loopStart: number): number {
    const node = asNode(head);
    if (node === undefined) return scopeId;
    if (node.type === 'VariableDeclaration') {
      const kind = node.kind;
      if (kind === 'let' || kind === 'const') {
        const loopScope = this.createScope(
          'block',
          scopeId,
          this.currentScope(scopeId).functionId,
          this.currentScope(scopeId).strict,
          loopStart,
        );
        for (const declarator of asNodes(node.declarations)) {
          const id = asNode(declarator.id);
          if (id !== undefined) {
            this.declarePattern(id, loopScope, kind, { forHead: true, tdz: true });
          }
          const init = asNode(declarator.init);
          if (init !== undefined) this.visit(init, loopScope);
        }
        return loopScope;
      }
      this.visitVariableDeclaration(node, scopeId);
      return scopeId;
    }
    this.visit(node, scopeId);
    return scopeId;
  }

  private visitClass(node: AstNode, scopeId: number): void {
    const classScope = this.createScope('class', scopeId, this.currentScope(scopeId).functionId, true, typeof node.start === 'number' ? node.start : -1);
    // A class body always has an inner binding for its own name, so
    // `class A { m() { return A; } }` resolves to the class even after the outer
    // `A` binding is reassigned.
    const id = asNode(node.id);
    if (id !== undefined) {
      this.declare(classScope, String(id.name), 'class', { tdz: true });
    }
    const superClass = asNode(node.superClass);
    if (superClass !== undefined) this.visit(superClass, classScope);
    const body = asNode(node.body);
    if (body !== undefined) {
      for (const member of asNodes(body.body)) this.visit(member, classScope);
    }
  }

  private declarePattern(
    pattern: AstNode,
    scopeId: number,
    kind: BindingKind,
    options: { forHead?: boolean; tdz?: boolean } = {},
  ): void {
    switch (pattern.type) {
      case 'Identifier': {
        this.declare(scopeId, String(pattern.name), kind, {
          tdz: options.tdz ?? (kind === 'let' || kind === 'const' || kind === 'class'),
          forHead: options.forHead ?? false,
        });
        return;
      }
      case 'ObjectPattern': {
        for (const property of asNodes(pattern.properties)) {
          if (property.type === 'RestElement') {
            const argument = asNode(property.argument);
            if (argument !== undefined) {
              this.declarePattern(argument, scopeId, kind, options);
            }
            continue;
          }
          if (property.computed === true) {
            const key = asNode(property.key);
            if (key !== undefined) this.visit(key, scopeId);
          }
          const value = asNode(property.value);
          if (value !== undefined) this.declarePattern(value, scopeId, kind, options);
        }
        return;
      }
      case 'ArrayPattern': {
        for (const element of asNodes(pattern.elements)) {
          this.declarePattern(element, scopeId, kind, options);
        }
        return;
      }
      case 'AssignmentPattern': {
        const left = asNode(pattern.left);
        if (left !== undefined) this.declarePattern(left, scopeId, kind, options);
        const right = asNode(pattern.right);
        if (right !== undefined) this.visit(right, scopeId);
        return;
      }
      case 'RestElement': {
        const argument = asNode(pattern.argument);
        if (argument !== undefined) this.declarePattern(argument, scopeId, kind, options);
        return;
      }
      default:
        this.visit(pattern, scopeId);
    }
  }

  private visitAssignmentTarget(target: unknown, scopeId: number): void {
    const node = asNode(target);
    if (node === undefined) return;
    switch (node.type) {
      case 'Identifier':
        this.addReference(node, scopeId, true);
        return;
      case 'ObjectPattern': {
        for (const property of asNodes(node.properties)) {
          if (property.type === 'RestElement') {
            this.visitAssignmentTarget(property.argument, scopeId);
            continue;
          }
          if (property.computed === true) {
            const key = asNode(property.key);
            if (key !== undefined) this.visit(key, scopeId);
          }
          this.visitAssignmentTarget(property.value, scopeId);
        }
        return;
      }
      case 'ArrayPattern': {
        for (const element of asNodes(node.elements)) this.visitAssignmentTarget(element, scopeId);
        return;
      }
      case 'AssignmentPattern': {
        this.visitAssignmentTarget(node.left, scopeId);
        const right = asNode(node.right);
        if (right !== undefined) this.visit(right, scopeId);
        return;
      }
      case 'RestElement': {
        this.visitAssignmentTarget(node.argument, scopeId);
        return;
      }
      case 'MemberExpression': {
        this.visit(node, scopeId);
        return;
      }
      default:
        this.visit(node, scopeId);
    }
  }

  private enterFunction(node: AstNode, outerScopeId: number, isArrow: boolean): void {
    const body = asNode(node.body);
    const outer = this.currentScope(outerScopeId);
    const strict = outer.strict || (body?.type === 'BlockStatement' && hasUseStrict(body));
    const parentFunctionId = this.currentFunctionId;

    // A named function expression binds its own name outside the function scope,
    // so a `let`/`var` of the same name inside shadows it.
    let enclosingScopeId = outerScopeId;
    const expressionName = asNode(node.id);
    if (node.type === 'FunctionExpression' && expressionName !== undefined) {
      enclosingScopeId = this.createScope('function-name', outerScopeId, outer.functionId, strict, typeof node.start === 'number' ? node.start : -1);
      this.declare(enclosingScopeId, String(expressionName.name), 'function');
    }

    const functionId = this.functions.length;
    const functionScope = this.createScope('function', enclosingScopeId, functionId, strict, typeof node.start === 'number' ? node.start : -1);

    const params = asNodes(node.params);
    let simple = true;
    for (const param of params) {
      if (param.type !== 'Identifier') simple = false;
    }
    // `fn.length` counts parameters before the first default or rest parameter.
    let paramCount = 0;
    for (const param of params) {
      if (param.type === 'AssignmentPattern' || param.type === 'RestElement') break;
      paramCount++;
    }
    for (const param of params) this.declarePattern(param, functionScope, 'param');

    const info: FunctionInfo = {
      id: functionId,
      scopeId: functionScope,
      parentFunctionId,
      strict,
      isArrow,
      isAsync: node.async === true,
      isGenerator: node.generator === true,
      usesThis: false,
      usesArguments: false,
      usesNewTarget: false,
      usesSuper: false,
      paramCount,
      totalParams: params.length,
      isMappedArguments: !strict && !isArrow && simple,
    };
    this.functions.push(info);

    if (!isArrow) {
      this.declare(functionScope, 'arguments', 'arguments');
    }

    this.currentFunctionId = functionId;
    if (body !== undefined) {
      if (body.type === 'BlockStatement') {
        for (const statement of asNodes(body.body)) this.visit(statement, functionScope);
      } else {
        this.visit(body, functionScope);
      }
    }
    this.currentFunctionId = parentFunctionId;
  }

  private markFunction(scopeId: number, apply: (fn: FunctionInfo) => void): boolean {
    let current: number | null = scopeId;
    while (current !== null) {
      const scope: ScopeInfo = this.scopes[current]!;
      if (scope.functionId !== null) {
        const fn = this.functions[scope.functionId];
        if (fn !== undefined && !fn.isArrow) {
          apply(fn);
          return true;
        }
      }
      current = scope.parentId;
    }
    return false;
  }

  private resolve(): void {
    const byScope = new Map<number, Map<string, number>>();
    for (const binding of this.bindings) {
      let map = byScope.get(binding.scopeId);
      if (map === undefined) {
        map = new Map<string, number>();
        byScope.set(binding.scopeId, map);
      }
      map.set(binding.name, binding.id);
    }

    for (const reference of this.references) {
      let current: number | null = reference.scopeId;
      while (current !== null) {
        const hit = byScope.get(current)?.get(reference.name);
        if (hit !== undefined) {
          reference.bindingId = hit;
          this.bindings[hit]!.referenceIds.push(reference.id);
          break;
        }
        current = this.scopes[current]!.parentId;
      }
    }

    for (const bindingId of this.forHeadBindings) {
      const binding = this.bindings[bindingId];
      if (binding === undefined) continue;
      const bindingFunction = this.scopes[binding.scopeId]!.functionId;
      binding.perIteration = binding.referenceIds.some((referenceId) => {
        const reference = this.references[referenceId];
        return reference !== undefined && reference.functionId !== bindingFunction;
      });
    }

    for (const reference of this.references) {
      if (reference.bindingId === null) continue;
      const binding = this.bindings[reference.bindingId];
      if (binding?.kind === 'arguments' && reference.functionId !== null) {
        const fn = this.functions.find((entry) => entry.scopeId === binding.scopeId);
        if (fn !== undefined) fn.usesArguments = true;
      }
    }
  }
}

export function analyzeScopes(program: unknown, options: AnalyzeOptions = {}): ScopeGraph {
  const root = asNode(program);
  if (root === undefined || root.type !== 'Program') {
    throw new TypeError('analyzeScopes expects a Program node');
  }
  const sourceType = options.sourceType ?? 'module';
  return new ScopeBuilder(sourceType).build(root);
}
