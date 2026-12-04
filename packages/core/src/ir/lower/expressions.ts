import { asNode, asNodes, startOf, type AstNode } from '../ast.js';
import type { IrOp } from '../types.js';
import {
  BINARY_OP,
  UNARY_OP,
  UnsupportedSyntaxError,
  type LowerContext,
} from './context.js';

export function lowerExpression(ctx: LowerContext, node: AstNode): number {
  switch (node.type) {
    case 'Literal':
      return lowerLiteral(ctx, node);
    case 'Identifier':
      return lowerIdentifier(ctx, node);
    case 'UnaryExpression':
      return lowerUnary(ctx, node);
    case 'BinaryExpression':
      return lowerBinary(ctx, node);
    case 'LogicalExpression':
      return lowerLogical(ctx, node);
    case 'ConditionalExpression':
      return lowerConditional(ctx, node);
    case 'AssignmentExpression':
      return lowerAssignment(ctx, node);
    case 'UpdateExpression':
      return lowerUpdate(ctx, node);
    case 'CallExpression':
      return ctx.dispatch.lowerCall(ctx, node);
    case 'NewExpression':
      return ctx.dispatch.lowerNew(ctx, node);
    case 'AwaitExpression':
      return lowerAwait(ctx, node);
    case 'TemplateLiteral':
      return lowerTemplate(ctx, node);
    case 'TaggedTemplateExpression':
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'tagged template');
    case 'FunctionExpression':
    case 'ArrowFunctionExpression': {
      const fnId = ctx.module.functionIdByStart.get(startOf(node));
      if (fnId === undefined) {
        throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing function id');
      }
      const dst = ctx.alloc();
      const nameBinding = ctx.namedFunctionBinding(node);
      if (nameBinding === undefined) {
        ctx.functionValue(fnId, dst);
        return dst;
      }
      // Each evaluation owns its name cell, so distinct evaluations never share
      // a self-reference. The cell exists before the closure so captures align.
      const cell = ctx.alloc();
      ctx.emit({ op: 'CELL_NEW', dst: cell, initSrc: ctx.undefinedSlot() });
      ctx.cellSlots.set(nameBinding.id, cell);
      ctx.functionValue(fnId, dst);
      ctx.emit({ op: 'CELL_SET', cellSlot: cell, src: dst });
      return dst;
    }
    case 'ClassExpression':
      return ctx.dispatch.lowerClass(ctx, node, false);
    case 'ObjectExpression':
      return lowerObject(ctx, node);
    case 'ArrayExpression':
      return lowerArray(ctx, node);
    case 'MemberExpression':
      return lowerMember(ctx, node);
    case 'ThisExpression': {
      const dst = ctx.alloc();
      ctx.emit({ op: 'GET_THIS', dst });
      return dst;
    }
    default:
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'not lowered in v0');
  }
}

function lowerObject(ctx: LowerContext, node: AstNode): number {
  const dst = ctx.alloc();
  ctx.emit({ op: 'OBJ_NEW', dst });
  for (const property of asNodes(node.properties)) {
    if (property.type === 'SpreadElement') {
      const source = lowerExpression(ctx, asNode(property.argument)!);
      ctx.emit({ op: 'OBJ_SPREAD', obj: dst, src: source });
      continue;
    }
    if (property.type !== 'Property') {
      throw new UnsupportedSyntaxError(property.type, startOf(property), 'unsupported property');
    }
    if (property.kind !== 'init') {
      throw new UnsupportedSyntaxError(property.type, startOf(property), `${String(property.kind)} property`);
    }
    if (property.method === true) {
      throw new UnsupportedSyntaxError(property.type, startOf(property), 'method shorthand');
    }
    const key =
      property.computed === true
        ? lowerExpression(ctx, asNode(property.key)!)
        : ctx.propertyKey(asNode(property.key));
    const value = lowerExpression(ctx, asNode(property.value)!);
    ctx.emit({ op: 'SET_PROP', obj: dst, key, val: value });
  }
  return dst;
}

function lowerArray(ctx: LowerContext, node: AstNode): number {
  const rawElements = node.elements;
  const elements = asNodes(rawElements);
  if (Array.isArray(rawElements) && rawElements.length !== elements.length) {
    throw new UnsupportedSyntaxError(node.type, startOf(node), 'array hole');
  }
  // Without spread the elements fit one contiguous window; keep that path.
  if (!elements.some((element) => element.type === 'SpreadElement')) {
    const values = elements.map((element) => lowerExpression(ctx, element));
    const start = ctx.contiguous(values);
    const dst = ctx.alloc();
    ctx.emit({ op: 'ARR_NEW', dst, count: values.length, startSlot: start });
    return dst;
  }
  const dst = ctx.alloc();
  ctx.emit({ op: 'ARR_NEW', dst, count: 0, startSlot: ctx.contiguous([]) });
  for (const element of elements) {
    if (element.type === 'SpreadElement') {
      const source = lowerExpression(ctx, asNode(element.argument)!);
      ctx.dispatch.appendIterable(ctx, dst, source);
      continue;
    }
    const value = lowerExpression(ctx, element);
    ctx.emit({ op: 'ARR_PUSH', array: dst, src: value });
  }
  return dst;
}

function lowerMember(ctx: LowerContext, node: AstNode): number {
  if (node.optional === true) {
    throw new UnsupportedSyntaxError(node.type, startOf(node), 'optional chaining');
  }
  const object = asNode(node.object);
  if (object !== undefined && object.type === 'Super') {
    const key = ctx.memberKey(node);
    const dst = ctx.alloc();
    ctx.emit({ op: 'GET_SUPER', dst, key });
    return dst;
  }
  const target = lowerExpression(ctx, object!);
  const key = ctx.memberKey(node);
  const dst = ctx.alloc();
  ctx.emit({ op: 'GET_PROP', dst, obj: target, key });
  return dst;
}

function lowerLiteral(ctx: LowerContext, node: AstNode): number {
  if (typeof node.bigint === 'string') {
    return ctx.constantSlot({ kind: 'bigint', value: node.bigint });
  }
  const regex = node.regex;
  if (regex !== null && typeof regex === 'object' && 'pattern' in regex) {
    const record = regex as { pattern?: unknown; flags?: unknown };
    return ctx.constantSlot({
      kind: 'regexp',
      pattern: String(record.pattern ?? ''),
      flags: String(record.flags ?? ''),
    });
  }
  const value = node.value;
  if (value === null) return ctx.constantSlot({ kind: 'null' });
  if (typeof value === 'boolean') return ctx.constantSlot({ kind: 'boolean', value });
  if (typeof value === 'number') return ctx.constantSlot({ kind: 'number', value });
  if (typeof value === 'string') return ctx.constantSlot({ kind: 'string', value });
  throw new UnsupportedSyntaxError(node.type, startOf(node), 'unsupported literal');
}

function lowerIdentifier(ctx: LowerContext, node: AstNode): number {
  const name = String(node.name);
  const reference = ctx.references.get(startOf(node));
  if (reference === undefined) {
    throw new UnsupportedSyntaxError('Identifier', startOf(node), `no reference recorded for ${name}`);
  }
  if (reference.bindingId === null) {
    if (name === 'undefined') return ctx.undefinedSlot();
    const dst = ctx.alloc();
    ctx.emit({
      op: 'LOAD_GLOBAL',
      dst,
      nameConstIdx: ctx.module.addConstant({ kind: 'string', value: name }),
    });
    return dst;
  }
  const binding = ctx.bindings.get(reference.bindingId);
  if (binding === undefined) throw new Error(`unknown binding ${String(reference.bindingId)}`);
  if (ctx.isOuterBinding(binding)) {
    const dst = ctx.alloc();
    ctx.emit({
      op: 'LOAD_GLOBAL',
      dst,
      nameConstIdx: ctx.module.addConstant({ kind: 'string', value: binding.name }),
    });
    return dst;
  }
  const cell = ctx.cellSlots.get(binding.id);
  if (cell !== undefined) {
    const dst = ctx.alloc();
    ctx.emit({ op: 'CELL_GET', dst, cellSlot: cell });
    return dst;
  }
  const source = ctx.slotFor(binding);
  if (binding.tdz || ctx.paramTdz.has(binding.id)) {
    ctx.emit({ op: 'CHECK_TDZ', src: source });
  }
  // Copy into a fresh register: a later write must not change a value already read.
  const dst = ctx.alloc();
  ctx.emit({ op: 'MOV', dst, src: source });
  return dst;
}

function lowerUnary(ctx: LowerContext, node: AstNode): number {
  const operator = String(node.operator);
  const argument = asNode(node.argument);
  if (argument === undefined) throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing operand');
  if (operator === 'void') {
    lowerExpression(ctx, argument);
    return ctx.constantSlot({ kind: 'undefined' });
  }
  if (operator === 'delete') {
    if (argument.type !== 'MemberExpression') {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'delete of a non-member');
    }
    const object = lowerExpression(ctx, asNode(argument.object)!);
    const key = ctx.memberKey(argument);
    const dst = ctx.alloc();
    ctx.emit({ op: 'DEL_PROP', dst, obj: object, key });
    return dst;
  }
  if (operator === 'typeof' && argument.type === 'Identifier') {
    const reference = ctx.references.get(startOf(argument));
    const binding =
      reference?.bindingId == null ? undefined : ctx.bindings.get(reference.bindingId);
    if (
      reference !== undefined &&
      (reference.bindingId === null || (binding !== undefined && ctx.isOuterBinding(binding)))
    ) {
      const dst = ctx.alloc();
      ctx.emit({
        op: 'TYPEOF_GLOBAL',
        dst,
        nameConstIdx: ctx.module.addConstant({ kind: 'string', value: String(argument.name) }),
      });
      return dst;
    }
  }
  const opcode = UNARY_OP[operator];
  if (opcode === undefined) {
    throw new UnsupportedSyntaxError(node.type, startOf(node), `unary operator ${operator}`);
  }
  const operand = lowerExpression(ctx, argument);
  const dst = ctx.alloc();
  ctx.emit({ op: opcode, dst, src: operand } as IrOp);
  return dst;
}

function lowerBinary(ctx: LowerContext, node: AstNode): number {
  const operator = String(node.operator);
  if (operator === '|') {
    const leftNode = asNode(node.left);
    const rightNode = asNode(node.right);
    if (
      rightNode?.type === 'Literal' &&
      rightNode.value === 0 &&
      leftNode?.type === 'BinaryExpression'
    ) {
      const innerOp = String(leftNode.operator);
      const i32Op =
        innerOp === '+'
          ? 'ADD_I32'
          : innerOp === '-'
            ? 'SUB_I32'
            : innerOp === '*'
              ? 'MUL_I32'
              : undefined;
      if (i32Op !== undefined) {
        const a = lowerExpression(ctx, asNode(leftNode.left)!);
        const b = lowerExpression(ctx, asNode(leftNode.right)!);
        const dst = ctx.alloc();
        ctx.emit({ op: i32Op, dst, a, b });
        return dst;
      }
    }
  }
  if (operator === 'in') {
    const key = lowerExpression(ctx, asNode(node.left)!);
    const object = lowerExpression(ctx, asNode(node.right)!);
    const dst = ctx.alloc();
    ctx.emit({ op: 'IN', dst, key, obj: object });
    return dst;
  }
  const opcode = BINARY_OP[operator];
  if (opcode === undefined) {
    throw new UnsupportedSyntaxError(node.type, startOf(node), `binary operator ${operator}`);
  }
  const left = lowerExpression(ctx, asNode(node.left)!);
  const right = lowerExpression(ctx, asNode(node.right)!);
  const dst = ctx.alloc();
  ctx.emit({ op: opcode, dst, a: left, b: right } as IrOp);
  return dst;
}

function lowerLogical(ctx: LowerContext, node: AstNode): number {
  const operator = String(node.operator);
  if (operator !== '&&' && operator !== '||' && operator !== '??') {
    throw new UnsupportedSyntaxError(node.type, startOf(node), `logical operator ${operator}`);
  }
  const left = lowerExpression(ctx, asNode(node.left)!);
  const result = ctx.alloc();
  const takeLeft = ctx.createBlock();
  const takeRight = ctx.createBlock();
  const join = ctx.createBlock();

  if (operator === '&&') {
    ctx.terminate({ op: 'JMP_IF_FALSE', condSlot: left, thenBlock: takeRight.id, elseBlock: takeLeft.id });
  } else if (operator === '||') {
    ctx.terminate({ op: 'JMP_IF_FALSE', condSlot: left, thenBlock: takeLeft.id, elseBlock: takeRight.id });
  } else {
    const nullish = ctx.alloc();
    ctx.emit({
      op: 'EQ',
      dst: nullish,
      a: left,
      b: ctx.constantSlot({ kind: 'null' }),
    });
    ctx.terminate({ op: 'JMP_IF_FALSE', condSlot: nullish, thenBlock: takeRight.id, elseBlock: takeLeft.id });
  }

  ctx.current = takeLeft;
  ctx.reachable = true;
  ctx.emit({ op: 'MOV', dst: result, src: left });
  ctx.terminate({ op: 'JMP', targetBlock: join.id });

  ctx.current = takeRight;
  ctx.reachable = true;
  const right = lowerExpression(ctx, asNode(node.right)!);
  ctx.emit({ op: 'MOV', dst: result, src: right });
  ctx.terminate({ op: 'JMP', targetBlock: join.id });

  ctx.current = join;
  ctx.reachable = true;
  return result;
}

function lowerConditional(ctx: LowerContext, node: AstNode): number {
  const test = lowerExpression(ctx, asNode(node.test)!);
  const result = ctx.alloc();
  const consequentBlock = ctx.createBlock();
  const alternateBlock = ctx.createBlock();
  const join = ctx.createBlock();

  ctx.terminate({ op: 'JMP_IF_FALSE', condSlot: test, thenBlock: consequentBlock.id, elseBlock: alternateBlock.id });

  ctx.current = consequentBlock;
  ctx.reachable = true;
  const consequent = lowerExpression(ctx, asNode(node.consequent)!);
  ctx.emit({ op: 'MOV', dst: result, src: consequent });
  ctx.terminate({ op: 'JMP', targetBlock: join.id });

  ctx.current = alternateBlock;
  ctx.reachable = true;
  const alternate = lowerExpression(ctx, asNode(node.alternate)!);
  ctx.emit({ op: 'MOV', dst: result, src: alternate });
  ctx.terminate({ op: 'JMP', targetBlock: join.id });

  ctx.current = join;
  ctx.reachable = true;
  return result;
}

function lowerUpdate(ctx: LowerContext, node: AstNode): number {
  const argument = asNode(node.argument);
  if (argument === undefined) {
    throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing update target');
  }
  if (argument.type === 'MemberExpression') return lowerMemberUpdate(ctx, node, argument);
  if (argument.type !== 'Identifier') {
    throw new UnsupportedSyntaxError(node.type, startOf(node), 'update target must be an identifier or member');
  }
  const reference = ctx.references.get(startOf(argument));
  if (reference === undefined) {
    throw new UnsupportedSyntaxError('Identifier', startOf(argument), 'no reference recorded');
  }
  const binding = reference.bindingId === null ? undefined : ctx.bindings.get(reference.bindingId);
  if (reference.bindingId !== null && binding === undefined) {
    throw new Error(`unknown binding ${String(reference.bindingId)}`);
  }
  if (binding !== undefined) ctx.rejectImmutableWrite(argument, binding);
  const increment = node.operator === '++';
  const work = ctx.alloc();
  if (binding === undefined || ctx.isOuterBinding(binding)) {
    ctx.emit({
      op: 'LOAD_GLOBAL',
      dst: work,
      nameConstIdx: ctx.module.addConstant({ kind: 'string', value: String(argument.name) }),
    });
  } else {
    const cell = ctx.cellSlots.get(binding.id);
    if (cell !== undefined) {
      ctx.emit({ op: 'CELL_GET', dst: work, cellSlot: cell });
    } else {
      ctx.emit({ op: 'MOV', dst: work, src: ctx.slotFor(binding) });
    }
  }
  const dst = ctx.alloc();
  ctx.emit(
    node.prefix === true
      ? { op: increment ? 'INC' : 'DEC', target: work }
      : { op: increment ? 'POST_INC' : 'POST_DEC', dst, target: work },
  );
  ctx.storeReference(argument, binding, work);
  if (node.prefix === true) {
    ctx.emit({ op: 'MOV', dst, src: work });
  }
  return dst;
}

function lowerMemberUpdate(ctx: LowerContext, node: AstNode, member: AstNode): number {
  const object = lowerExpression(ctx, asNode(member.object)!);
  const key = ctx.memberKey(member);
  const current = ctx.alloc();
  ctx.emit({ op: 'GET_PROP', dst: current, obj: object, key });
  const increment = node.operator === '++';
  const dst = ctx.alloc();
  ctx.emit(
    node.prefix === true
      ? { op: increment ? 'INC' : 'DEC', target: current }
      : { op: increment ? 'POST_INC' : 'POST_DEC', dst, target: current },
  );
  ctx.emit({ op: 'SET_PROP', obj: object, key, val: current });
  if (node.prefix === true) {
    ctx.emit({ op: 'MOV', dst, src: current });
  }
  return dst;
}

function lowerMemberAssignment(ctx: LowerContext, node: AstNode, member: AstNode): number {
  const operator = String(node.operator);
  const object = lowerExpression(ctx, asNode(member.object)!);
  const key = ctx.memberKey(member);
  if (operator === '=') {
    const value = lowerExpression(ctx, asNode(node.right)!);
    ctx.emit({ op: 'SET_PROP', obj: object, key, val: value });
    return value;
  }
  const opcode = BINARY_OP[operator.slice(0, -1)];
  if (opcode === undefined) {
    throw new UnsupportedSyntaxError(node.type, startOf(node), `assignment operator ${operator}`);
  }
  const current = ctx.alloc();
  ctx.emit({ op: 'GET_PROP', dst: current, obj: object, key });
  const right = lowerExpression(ctx, asNode(node.right)!);
  const value = ctx.alloc();
  ctx.emit({ op: opcode, dst: value, a: current, b: right } as IrOp);
  ctx.emit({ op: 'SET_PROP', obj: object, key, val: value });
  return value;
}

function lowerAssignment(ctx: LowerContext, node: AstNode): number {
  const operator = String(node.operator);
  const left = asNode(node.left);
  if (left !== undefined && left.type === 'MemberExpression') {
    return lowerMemberAssignment(ctx, node, left);
  }
  if (left !== undefined && (left.type === 'ObjectPattern' || left.type === 'ArrayPattern')) {
    if (operator !== '=') {
      throw new UnsupportedSyntaxError(node.type, startOf(node), `assignment operator ${operator}`);
    }
    const value = lowerExpression(ctx, asNode(node.right)!);
    ctx.dispatch.lowerAssignmentPattern(ctx, left, value);
    return value;
  }
  if (left === undefined || left.type !== 'Identifier') {
    throw new UnsupportedSyntaxError(node.type, startOf(node), 'assignment target must be an identifier or member');
  }
  const reference = ctx.references.get(startOf(left));
  if (reference === undefined) {
    throw new UnsupportedSyntaxError('Identifier', startOf(left), 'no reference recorded');
  }
  const binding = reference.bindingId === null ? undefined : ctx.bindings.get(reference.bindingId);
  ctx.rejectImmutableWrite(node, binding);

  if (operator === '=') {
    const value = lowerExpression(ctx, asNode(node.right)!);
    ctx.storeReference(left, binding, value);
    return value;
  }

  const opcode = BINARY_OP[operator.slice(0, -1)];
  if (opcode === undefined) {
    throw new UnsupportedSyntaxError(node.type, startOf(node), `assignment operator ${operator}`);
  }
  const current = lowerIdentifier(ctx, left);
  const right = lowerExpression(ctx, asNode(node.right)!);
  const value = ctx.alloc();
  ctx.emit({ op: opcode, dst: value, a: current, b: right } as IrOp);
  ctx.storeReference(left, binding, value);
  return value;
}

function lowerAwait(ctx: LowerContext, node: AstNode): number {
  if (!ctx.isAsync) {
    throw new UnsupportedSyntaxError(node.type, startOf(node), 'await outside an async function');
  }
  const argument = asNode(node.argument);
  if (argument === undefined) {
    throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing awaited value');
  }
  return ctx.awaitSlot(lowerExpression(ctx, argument));
}

/**
 * Concatenates cooked quasis with the substitutions. Substitutions use
 * `ADD_ANY`, so an object with a `Symbol.toPrimitive` sees the `default` hint
 * instead of the spec's `string` hint; primitive values match exactly.
 */
function lowerTemplate(ctx: LowerContext, node: AstNode): number {
  const quasis = asNodes(node.quasis);
  const expressions = asNodes(node.expressions);
  const cooked = (index: number): string => {
    const value = quasis[index]?.value as { cooked?: unknown } | undefined;
    if (typeof value?.cooked !== 'string') {
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'invalid template quasi');
    }
    return value.cooked;
  };

  let result = ctx.constantSlot({ kind: 'string', value: cooked(0) });
  for (let index = 0; index < expressions.length; index++) {
    const substituted = lowerExpression(ctx, expressions[index]!);
    const joined = ctx.alloc();
    ctx.emit({ op: 'ADD_ANY', dst: joined, a: result, b: substituted });
    const tail = ctx.constantSlot({ kind: 'string', value: cooked(index + 1) });
    const next = ctx.alloc();
    ctx.emit({ op: 'ADD_ANY', dst: next, a: joined, b: tail });
    result = next;
  }
  return result;
}
