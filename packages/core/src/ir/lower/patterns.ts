import { asNode, asNodes, startOf, type AstNode } from '../ast.js';
import { UnsupportedSyntaxError, type LowerContext } from './context.js';

export function lowerVariableDeclaration(ctx: LowerContext, node: AstNode): void {
  const kind = node.kind;
  if (kind !== 'var' && kind !== 'let' && kind !== 'const') {
    throw new UnsupportedSyntaxError(node.type, startOf(node), `declaration kind ${String(kind)}`);
  }
  const targetScope = kind === 'var' ? ctx.scopeId : ctx.currentScopeId;
  for (const declarator of asNodes(node.declarations)) {
    const id = asNode(declarator.id);
    if (id === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing declarator');
    }
    const init = asNode(declarator.init);
    if (id.type === 'Identifier') {
      const binding = ctx.bindingByName(targetScope, String(id.name));
      if (binding === undefined) {
        throw new UnsupportedSyntaxError(node.type, startOf(node), `no binding for ${String(id.name)}`);
      }
      if (init !== undefined) {
        const value = ctx.dispatch.lowerExpression(ctx, init);
        ctx.writeBinding(binding, value);
      } else if (kind !== 'var') {
        ctx.writeBinding(binding, ctx.undefinedSlot());
      }
      continue;
    }
    if (init === undefined) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'destructuring declaration needs an initializer');
    }
    lowerPattern(ctx, id, ctx.dispatch.lowerExpression(ctx, init), targetScope);
  }
}

/**
 * Writes a binding pattern from an already evaluated value.
 *
 * Array patterns index the source instead of running the iterator protocol:
 * arrays, strings and array-likes match, arbitrary iterables do not. Rest
 * elements slice from the same numeric index.
 */
export function lowerPattern(
  ctx: LowerContext,
  pattern: AstNode,
  value: number,
  scopeId: number,
  fresh = false,
): void {
  walkPattern(ctx, pattern, value, (target, held) => {
    if (target.type !== 'Identifier') {
      throw new UnsupportedSyntaxError(target.type, startOf(target), 'unsupported binding pattern');
    }
    const binding = ctx.bindingByName(scopeId, String(target.name));
    if (binding === undefined) {
      throw new UnsupportedSyntaxError(target.type, startOf(target), `no binding for ${String(target.name)}`);
    }
    ctx.writeTarget(binding, held, fresh);
  });
}

/** Writes an assignment pattern: identifiers and members, no declarations. */
export function lowerAssignmentPattern(ctx: LowerContext, pattern: AstNode, value: number): void {
  walkPattern(ctx, pattern, value, (target, held) => writeAssignmentTarget(ctx, target, held));
}

/**
 * Walks the shape of a pattern, reading each level from the source value and
 * handing the leaves to `write`. Defaults stay lazy because `defaultedValue`
 * branches before the leaf is reached.
 */
function walkPattern(
  ctx: LowerContext,
  pattern: AstNode,
  value: number,
  write: (target: AstNode, value: number) => void,
): void {
  switch (pattern.type) {
    case 'AssignmentPattern':
      walkPattern(ctx, patternTail(pattern), defaultedValue(ctx, pattern, value), write);
      return;
    case 'ObjectPattern': {
      const keys: number[] = [];
      for (const property of asNodes(pattern.properties)) {
        if (property.type === 'RestElement') {
          const target = asNode(property.argument);
          if (target === undefined) {
            throw new UnsupportedSyntaxError(property.type, startOf(property), 'missing rest target');
          }
          const exclusions = ctx.alloc();
          ctx.emit({
            op: 'ARR_NEW',
            dst: exclusions,
            count: keys.length,
            startSlot: ctx.contiguous(keys),
          });
          const rest = ctx.alloc();
          ctx.emit({ op: 'OBJECT_REST', dst: rest, src: value, exclusions });
          walkPattern(ctx, target, rest, write);
          return;
        }
        if (property.type !== 'Property') {
          throw new UnsupportedSyntaxError(property.type, startOf(property), 'unsupported object pattern entry');
        }
        const key =
          property.computed === true
            ? ctx.dispatch.lowerExpression(ctx, asNode(property.key)!)
            : ctx.propertyKey(asNode(property.key));
        keys.push(key);
        const held = ctx.alloc();
        ctx.emit({ op: 'GET_PROP', dst: held, obj: value, key });
        const target = asNode(property.value);
        if (target === undefined) {
          throw new UnsupportedSyntaxError(property.type, startOf(property), 'missing pattern target');
        }
        walkPattern(ctx, target, held, write);
      }
      return;
    }
    case 'ArrayPattern': {
      const rawElements = pattern.elements;
      const elements = Array.isArray(rawElements) ? rawElements : [];
      for (let index = 0; index < elements.length; index++) {
        const element = asNode(elements[index]);
        if (element === undefined) continue;
        if (element.type === 'RestElement') {
          const target = asNode(element.argument);
          if (target === undefined) {
            throw new UnsupportedSyntaxError(element.type, startOf(element), 'missing rest target');
          }
          const rest = ctx.alloc();
          ctx.emit({ op: 'ARRAY_REST', dst: rest, src: value, start: index });
          walkPattern(ctx, target, rest, write);
          return;
        }
        const held = ctx.alloc();
        ctx.emit({
          op: 'GET_PROP',
          dst: held,
          obj: value,
          key: ctx.constantSlot({ kind: 'number', value: index }),
        });
        walkPattern(ctx, element, held, write);
      }
      return;
    }
    case 'RestElement':
      throw new UnsupportedSyntaxError(pattern.type, startOf(pattern), 'rest element');
    default:
      write(pattern, value);
  }
}

function writeAssignmentTarget(ctx: LowerContext, target: AstNode, value: number): void {
  if (target.type === 'MemberExpression') {
    if (target.optional === true) {
      throw new UnsupportedSyntaxError(target.type, startOf(target), 'optional chaining');
    }
    const object = ctx.dispatch.lowerExpression(ctx, asNode(target.object)!);
    const key = ctx.memberKey(target);
    ctx.emit({ op: 'SET_PROP', obj: object, key, val: value });
    return;
  }
  if (target.type !== 'Identifier') {
    throw new UnsupportedSyntaxError(target.type, startOf(target), 'assignment target must be an identifier or member');
  }
  const reference = ctx.references.get(startOf(target));
  if (reference === undefined) {
    throw new UnsupportedSyntaxError(target.type, startOf(target), 'no reference recorded');
  }
  const binding = reference.bindingId === null ? undefined : ctx.bindings.get(reference.bindingId);
  ctx.rejectImmutableWrite(target, binding);
  ctx.storeReference(target, binding, value);
}

/** `left = right`: the right side runs only when the value is undefined. */
function defaultedValue(ctx: LowerContext, pattern: AstNode, value: number): number {
  const fallback = asNode(pattern.right);
  if (fallback === undefined) {
    throw new UnsupportedSyntaxError(pattern.type, startOf(pattern), 'missing default value');
  }
  const isUndefined = ctx.alloc();
  ctx.emit({ op: 'SEQ', dst: isUndefined, a: value, b: ctx.undefinedSlot() });
  const useDefault = ctx.createBlock();
  const useValue = ctx.createBlock();
  const join = ctx.createBlock();
  ctx.terminate({
    op: 'JMP_IF_FALSE',
    condSlot: isUndefined,
    thenBlock: useDefault.id,
    elseBlock: useValue.id,
  });

  ctx.current = useDefault;
  ctx.reachable = true;
  const result = ctx.alloc();
  const computed = ctx.dispatch.lowerExpression(ctx, fallback);
  ctx.emit({ op: 'MOV', dst: result, src: computed });
  ctx.terminate({ op: 'JMP', targetBlock: join.id });

  ctx.current = useValue;
  ctx.reachable = true;
  ctx.emit({ op: 'MOV', dst: result, src: value });
  ctx.terminate({ op: 'JMP', targetBlock: join.id });

  ctx.current = join;
  ctx.reachable = true;
  return result;
}

function patternTail(pattern: AstNode): AstNode {
  const left = asNode(pattern.left);
  if (left === undefined) {
    throw new UnsupportedSyntaxError(pattern.type, startOf(pattern), 'missing default target');
  }
  return left;
}
