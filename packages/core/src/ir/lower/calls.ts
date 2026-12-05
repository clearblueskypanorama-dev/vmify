import { asNode, asNodes, startOf, type AstNode } from '../ast.js';
import { UnsupportedSyntaxError, type LowerContext } from './context.js';

export function lowerNew(ctx: LowerContext, node: AstNode): number {
  const callee = asNode(node.callee);
  if (callee === undefined) {
    throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing constructor');
  }
  const args = asNodes(node.arguments);
  const hasSpread = args.some((argument) => argument.type === 'SpreadElement');
  const ctor = ctx.dispatch.lowerExpression(ctx, callee);
  if (hasSpread) {
    const argList = lowerArgumentList(ctx, args);
    const dst = ctx.alloc();
    ctx.emit({ op: 'NEW_ARGS', dst, ctor, args: argList });
    return dst;
  }
  const values = args.map((argument) => ctx.dispatch.lowerExpression(ctx, argument));
  const argStart = ctx.contiguous(values);
  const dst = ctx.alloc();
  ctx.emit({ op: 'NEW', dst, ctor, argCount: values.length, argStartSlot: argStart });
  return dst;
}

export function lowerCall(ctx: LowerContext, node: AstNode): number {
  if (node.optional === true) {
    throw new UnsupportedSyntaxError(node.type, startOf(node), 'optional call');
  }
  const callee = asNode(node.callee);
  if (callee === undefined) {
    throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing callee');
  }
  const args = asNodes(node.arguments);
  const hasSpread = args.some((argument) => argument.type === 'SpreadElement');

  // `super(...)` reuses the instance created by `new`; SET_THIS keeps later
  // reads of `this` pointing at whatever the parent constructor returned.
  if (callee.type === 'Super') {
    if (hasSpread) {
      const argList = lowerArgumentList(ctx, args);
      const dst = ctx.alloc();
      ctx.emit({ op: 'SUPER_CALL_ARGS', dst, args: argList });
      ctx.emit({ op: 'SET_THIS', src: dst });
      return dst;
    }
    const values = args.map((argument) => ctx.dispatch.lowerExpression(ctx, argument));
    const argStart = ctx.contiguous(values);
    const dst = ctx.alloc();
    ctx.emit({ op: 'SUPER_CALL', dst, argCount: values.length, argStartSlot: argStart });
    ctx.emit({ op: 'SET_THIS', src: dst });
    return dst;
  }

  // Method call: the receiver must be bound to the callee.
  if (callee.type === 'MemberExpression') {
    if (callee.optional === true) {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'optional chaining');
    }
    const receiverNode = asNode(callee.object);
    const property = asNode(callee.property);
    // Record an unshadowed `Math.imul(a, b)` so a profile with
    // `zeroIntrinsicCore` can lower it to `IMUL32` without guessing whether
    // `Math` was rebound (`V2-8d`).
    const intrinsic =
      callee.computed !== true &&
      property?.type === 'Identifier' &&
      property.name === 'imul' &&
      receiverNode?.type === 'Identifier' &&
      receiverNode.name === 'Math' &&
      ctx.references.get(startOf(receiverNode))?.bindingId == null &&
      !hasSpread &&
      args.length === 2
        ? ('math.imul' as const)
        : undefined;
    if (receiverNode !== undefined && receiverNode.type === 'Super') {
      const key = ctx.memberKey(callee);
      if (hasSpread) {
        // Look the method up first so a super getter runs before the arguments.
        const method = ctx.alloc();
        ctx.emit({ op: 'GET_SUPER', dst: method, key });
        const thisArg = ctx.alloc();
        ctx.emit({ op: 'GET_THIS', dst: thisArg });
        const argList = lowerArgumentList(ctx, args);
        const dst = ctx.alloc();
        ctx.emit({ op: 'CALL_ARGS', dst, callee: method, thisVal: thisArg, args: argList });
        return dst;
      }
      const values = args.map((argument) => ctx.dispatch.lowerExpression(ctx, argument));
      const argStart = ctx.contiguous(values);
      const dst = ctx.alloc();
      ctx.emit({
        op: 'CALL_SUPER',
        dst,
        key,
        argCount: values.length,
        argStartSlot: argStart,
      });
      return dst;
    }
    const receiver = ctx.dispatch.lowerExpression(ctx, receiverNode!);
    const key = ctx.memberKey(callee);
    if (hasSpread) {
      const method = ctx.alloc();
      ctx.emit({ op: 'GET_PROP', dst: method, obj: receiver, key });
      const argList = lowerArgumentList(ctx, args);
      const dst = ctx.alloc();
      ctx.emit({ op: 'CALL_ARGS', dst, callee: method, thisVal: receiver, args: argList });
      return dst;
    }
    const values = args.map((argument) => ctx.dispatch.lowerExpression(ctx, argument));
    const argStart = ctx.contiguous(values);
    const dst = ctx.alloc();
    ctx.emit({
      op: 'CALL_METHOD',
      dst,
      obj: receiver,
      key,
      argCount: values.length,
      argStartSlot: argStart,
      ...(intrinsic === undefined ? {} : { intrinsic }),
    });
    return dst;
  }

  if (!hasSpread && callee.type === 'Identifier') {
    // Fast path: a top-level function declaration that is never reassigned.
    const reference = ctx.references.get(startOf(callee));
    const binding = reference?.bindingId == null ? undefined : ctx.bindings.get(reference.bindingId);
    const directId =
      binding !== undefined &&
      binding.kind === 'function' &&
      !ctx.module.reassignedBindings.has(binding.id)
        ? ctx.module.functionIdByBinding.get(binding.id)
        : undefined;

    if (directId !== undefined && (ctx.module.capturedByFunction.get(directId)?.length ?? 0) === 0) {
      const values = args.map((argument) => ctx.dispatch.lowerExpression(ctx, argument));
      const argStart = ctx.contiguous(values);
      const dst = ctx.alloc();
      ctx.emit({ op: 'CALL_DIRECT', dst, fnId: directId, argCount: values.length, argStartSlot: argStart });
      return dst;
    }
  }

  const calleeValue = ctx.dispatch.lowerExpression(ctx, callee);
  if (hasSpread) {
    const argList = lowerArgumentList(ctx, args);
    const dst = ctx.alloc();
    ctx.emit({
      op: 'CALL_ARGS',
      dst,
      callee: calleeValue,
      thisVal: ctx.undefinedSlot(),
      args: argList,
    });
    return dst;
  }
  const values = args.map((argument) => ctx.dispatch.lowerExpression(ctx, argument));
  const argStart = ctx.contiguous(values);
  const dst = ctx.alloc();
  ctx.emit({ op: 'CALL', dst, callee: calleeValue, argCount: values.length, argStartSlot: argStart });
  return dst;
}

/** Materializes a call's arguments as an array in source order. */
function lowerArgumentList(ctx: LowerContext, args: readonly AstNode[]): number {
  const list = ctx.alloc();
  ctx.emit({ op: 'ARR_NEW', dst: list, count: 0, startSlot: ctx.contiguous([]) });
  for (const argument of args) {
    if (argument.type === 'SpreadElement') {
      const source = ctx.dispatch.lowerExpression(ctx, asNode(argument.argument)!);
      ctx.dispatch.appendIterable(ctx, list, source);
      continue;
    }
    const value = ctx.dispatch.lowerExpression(ctx, argument);
    ctx.emit({ op: 'ARR_PUSH', array: list, src: value });
  }
  return list;
}
