import { asNode, asNodes, startOf, type AstNode } from '../ast.js';
import { UnsupportedSyntaxError, type LowerContext } from './context.js';

export function lowerClass(ctx: LowerContext, node: AstNode, isDeclaration: boolean): number {
  const superClass = asNode(node.superClass);
  const body = asNode(node.body);
  if (body === undefined || body.type !== 'ClassBody') {
    throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing class body');
  }
  const members = asNodes(body.body);
  const id = asNode(node.id);
  const className = id === undefined ? '' : String(id.name);
  const outerScope = ctx.currentScopeId;

  // Validate the whole member list before emitting anything, so an
  // unsupported member never leaves a half-built class in the IR.
  let constructorMember: AstNode | undefined;
  for (const member of members) {
    if (member.type === 'PropertyDefinition') {
      throw new UnsupportedSyntaxError(member.type, startOf(member), 'class field');
    }
    if (member.type === 'StaticBlock') {
      throw new UnsupportedSyntaxError(member.type, startOf(member), 'static block');
    }
    if (member.type !== 'MethodDefinition') {
      throw new UnsupportedSyntaxError(member.type, startOf(member), 'unsupported class member');
    }
    const kind = String(member.kind);
    if (kind === 'get' || kind === 'set') {
      throw new UnsupportedSyntaxError(member.type, startOf(member), `${kind}ter method`);
    }
    const key = asNode(member.key);
    if (key !== undefined && key.type === 'PrivateIdentifier') {
      throw new UnsupportedSyntaxError(key.type, startOf(key), 'private class member');
    }
    if (kind === 'constructor') {
      if (constructorMember !== undefined) {
        throw new UnsupportedSyntaxError(member.type, startOf(member), 'duplicate constructor');
      }
      constructorMember = member;
    }
  }

  const classScope = ctx.scopes.scopes.find(
    (entry) => entry.kind === 'class' && entry.start === startOf(node),
  )?.id;
  if (classScope === undefined) {
    throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing class scope');
  }

  const previousScope = ctx.currentScopeId;
  ctx.currentScopeId = classScope;
  // The class scope declares only the inner name binding; it stays in TDZ
  // until the class body has been evaluated.
  ctx.initializeScope(classScope);

  // Heritage evaluates with the inner name still in TDZ, so `class C extends C`
  // throws like native code. Only VM classes are accepted at runtime.
  let parentSlot: number;
  if (superClass === undefined) {
    parentSlot = ctx.constantSlot({ kind: 'null' });
  } else {
    if (superClass.type === 'Literal' && superClass.value === null) {
      throw new UnsupportedSyntaxError(superClass.type, startOf(superClass), 'null superclass');
    }
    parentSlot = ctx.dispatch.lowerExpression(ctx, superClass);
  }

  // The constructor closure is built first because MAKE_CLASS needs it. No
  // observable code runs in between, since the class value is what computed
  // keys and method closures may observe.
  let ctorSlot: number;
  if (constructorMember === undefined) {
    ctorSlot = ctx.constantSlot({ kind: 'null' });
  } else {
    const ctorFnId = memberFunctionId(ctx, constructorMember);
    ctorSlot = ctx.alloc();
    ctx.functionValue(ctorFnId, ctorSlot);
  }

  const classSlot = ctx.alloc();
  ctx.emit({
    op: 'MAKE_CLASS',
    dst: classSlot,
    ctor: ctorSlot,
    parent: parentSlot,
    nameConstIdx: ctx.module.addConstant({ kind: 'string', value: className }),
  });

  const prototypeSlot = ctx.alloc();
  ctx.emit({
    op: 'GET_PROP',
    dst: prototypeSlot,
    obj: classSlot,
    key: ctx.constantSlot({ kind: 'string', value: 'prototype' }),
  });
  // A constructor's home is the prototype, so `super.x` in it resolves like
  // it does for instance methods.
  if (constructorMember !== undefined) {
    ctx.emit({ op: 'SET_HOME', closure: ctorSlot, home: prototypeSlot });
  }
  // Method definitions evaluate in source order, including their computed keys.
  for (const member of members) {
    if (member === constructorMember) continue;
    const keyNode = asNode(member.key);
    let key: number;
    if (member.computed === true) {
      if (keyNode === undefined) {
        throw new UnsupportedSyntaxError(member.type, startOf(member), 'missing computed key');
      }
      key = ctx.dispatch.lowerExpression(ctx, keyNode);
    } else {
      key = ctx.propertyKey(keyNode);
    }
    const fnId = memberFunctionId(ctx, member);
    const methodSlot = ctx.alloc();
    ctx.functionValue(fnId, methodSlot);
    const homeSlot = member.static === true ? classSlot : prototypeSlot;
    ctx.emit({ op: 'SET_HOME', closure: methodSlot, home: homeSlot });
    ctx.emit({ op: 'SET_PROP', obj: homeSlot, key, val: methodSlot });
  }

  // The class name binding stays in TDZ while elements are evaluated, so a
  // computed key that reads it throws like native code.
  const inner = ctx.scopes.bindings.find(
    (binding) => binding.scopeId === classScope && binding.kind === 'class' && binding.name === className,
  );
  if (inner !== undefined) ctx.writeBinding(inner, classSlot);

  ctx.currentScopeId = previousScope;

  if (isDeclaration && id !== undefined) {
    const binding = ctx.bindingByName(outerScope, className);
    if (binding === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), `no binding for ${className}`);
    }
    ctx.writeBinding(binding, classSlot);
  }
  return classSlot;
}

/** Resolves the function id of a constructor or method's `value`. */
function memberFunctionId(ctx: LowerContext, member: AstNode): number {
  const value = asNode(member.value);
  if (value === undefined || value.type !== 'FunctionExpression') {
    throw new UnsupportedSyntaxError(
      member.type,
      startOf(member),
      'class method must be a plain function',
    );
  }
  const fnId = ctx.module.functionIdByStart.get(startOf(value));
  if (fnId === undefined) {
    throw new UnsupportedSyntaxError(value.type, startOf(value), 'missing method function id');
  }
  return fnId;
}
