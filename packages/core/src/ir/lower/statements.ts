import { asNode, asNodes, startOf, type AstNode } from '../ast.js';
import { UnsupportedSyntaxError, type AbruptAction, type LowerContext } from './context.js';

export function lowerStatements(ctx: LowerContext, statements: readonly AstNode[]): void {
  for (const statement of statements) {
    if (!ctx.reachable) return;
    lowerStatement(ctx, statement);
  }
}

export function lowerStatement(ctx: LowerContext, node: AstNode): void {
  switch (node.type) {
    case 'EmptyStatement':
      return;
    case 'FunctionDeclaration':
      return;
    case 'ClassDeclaration':
      ctx.dispatch.lowerClass(ctx, node, true);
      return;
    case 'BlockStatement': {
      const blockScope = ctx.scopeAt(node, 'block');
      if (blockScope === undefined) throw new Error(`no block scope at ${String(startOf(node))}`);
      const previousScope = ctx.currentScopeId;
      ctx.currentScopeId = blockScope;
      ctx.initializeScope(blockScope);
      lowerStatements(ctx, asNodes(node.body));
      ctx.currentScopeId = previousScope;
      return;
    }
    case 'ExpressionStatement': {
      const expression = asNode(node.expression);
      // A directive prologue entry is a bare string literal: it has no runtime
      // effect, and keeping it would leak `"use vmify"` into the constant pool.
      if (
        expression?.type === 'Literal' &&
        typeof (expression as { readonly value?: unknown }).value === 'string'
      ) {
        return;
      }
      if (expression !== undefined) ctx.dispatch.lowerExpression(ctx, expression);
      return;
    }
    case 'VariableDeclaration':
      ctx.dispatch.lowerVariableDeclaration(ctx, node);
      return;
    case 'ReturnStatement': {
      const argument = asNode(node.argument);
      const value =
        argument === undefined ? ctx.undefinedSlot() : ctx.dispatch.lowerExpression(ctx, argument);
      ctx.runAbruptActions();
      if (ctx.reachable) ctx.terminate({ op: 'RET', valSlot: value });
      ctx.reachable = false;
      return;
    }
    case 'IfStatement':
      lowerIf(ctx, node);
      return;
    case 'SwitchStatement':
      lowerSwitch(ctx, node);
      return;
    case 'LabeledStatement':
      lowerLabeled(ctx, node);
      return;
    case 'ThrowStatement': {
      const argument = asNode(node.argument);
      if (argument === undefined) {
        throw new UnsupportedSyntaxError(node.type, startOf(node), 'missing thrown value');
      }
      const value = ctx.dispatch.lowerExpression(ctx, argument);
      ctx.terminate({ op: 'THROW', errSlot: value });
      ctx.reachable = false;
      return;
    }
    case 'TryStatement':
      lowerTry(ctx, node);
      return;
    case 'WhileStatement':
      lowerWhile(ctx, node);
      return;
    case 'DoWhileStatement':
      lowerDoWhile(ctx, node);
      return;
    case 'ForStatement':
      lowerFor(ctx, node);
      return;
    case 'ForOfStatement':
      ctx.dispatch.lowerForOf(ctx, node);
      return;
    case 'BreakStatement':
    case 'ContinueStatement': {
      const isContinue = node.type === 'ContinueStatement';
      const labelNode = asNode(node.label);
      const label = labelNode === undefined ? null : String(labelNode.name);
      const target = ctx.findJumpTarget(label, isContinue);
      if (target === undefined) {
        throw new UnsupportedSyntaxError(
          node.type,
          startOf(node),
          isContinue ? 'continue outside a loop' : 'break outside a loop or switch',
        );
      }
      ctx.runAbruptActions(isContinue ? target.continueDepth : target.actionDepth);
      if (!ctx.reachable) return;
      const destination = isContinue ? target.continueBlock : target.breakBlock;
      if (destination === null) {
        throw new UnsupportedSyntaxError(node.type, startOf(node), 'continue target is not a loop');
      }
      ctx.terminate({ op: 'JMP', targetBlock: destination });
      ctx.reachable = false;
      return;
    }
    default:
      throw new UnsupportedSyntaxError(node.type, startOf(node), 'not lowered in v0');
  }
}

function lowerTry(ctx: LowerContext, node: AstNode): void {
  const finalizer = asNode(node.finalizer);
  const handler = asNode(node.handler);
  if (finalizer === undefined && handler === undefined) {
    throw new UnsupportedSyntaxError(node.type, startOf(node), 'try without catch or finally');
  }
  const param = handler === undefined ? undefined : asNode(handler.param);
  if (param !== undefined && param.type === 'RestElement') {
    throw new UnsupportedSyntaxError(node.type, startOf(node), 'catch parameter rest element');
  }

  // `finally` is duplicated at each exit rather than run from a shared block.
  // That keeps the runtime free of completion records; it becomes a problem only
  // when `await` lands inside a finalizer (each copy would need a resume point).
  const finallyAction: AbruptAction | undefined =
    finalizer === undefined ? undefined : { kind: 'finally', body: finalizer };
  if (finallyAction !== undefined) ctx.abruptStack.push(finallyAction);

  const tryEntry = ctx.createBlock();
  ctx.terminate({ op: 'JMP', targetBlock: tryEntry.id });
  ctx.current = tryEntry;
  ctx.reachable = true;
  const startId = tryEntry.id;
  const body = asNode(node.block);
  if (body !== undefined) lowerStatement(ctx, body);
  const lastBodyId = ctx.blocks[ctx.blocks.length - 1]!.id;

  const catchBlock = handler !== undefined ? ctx.createBlock() : undefined;
  const rethrowBlock = finalizer !== undefined ? ctx.createBlock() : undefined;
  const afterBlock = ctx.createBlock();

  if (ctx.reachable) {
    if (finallyAction !== undefined) ctx.runActionOnce(finallyAction);
    ctx.terminate({ op: 'JMP', targetBlock: afterBlock.id });
  }
  if (finallyAction !== undefined) ctx.abruptStack.pop();

  let catchBinding: { slot: number; param: AstNode | undefined } | null = null;
  if (catchBlock !== undefined) {
    catchBinding = bindCatchBlock(ctx, handler!);
    ctx.exceptions.push({
      tryStartBlock: startId,
      tryEndBlock: lastBodyId,
      catchBlock: catchBlock.id,
      catchSlot: catchBinding?.slot ?? null,
      finallyBlock: null,
    });
  } else if (rethrowBlock !== undefined) {
    const exceptionSlot = ctx.alloc();
    ctx.exceptions.push({
      tryStartBlock: startId,
      tryEndBlock: lastBodyId,
      catchBlock: rethrowBlock.id,
      catchSlot: exceptionSlot,
      finallyBlock: null,
    });
    ctx.lowerRethrowBlock(rethrowBlock, finallyAction!, exceptionSlot);
  }

  if (catchBlock !== undefined) {
    if (finallyAction !== undefined) ctx.abruptStack.push(finallyAction);
    ctx.current = catchBlock;
    ctx.reachable = true;
    const catchScope = ctx.scopeAt(handler!, 'catch');
    if (catchScope !== undefined) {
      const previousScope = ctx.currentScopeId;
      ctx.currentScopeId = catchScope;
      ctx.initializeScope(catchScope);
      ctx.currentScopeId = previousScope;
      if (catchBinding?.param !== undefined && catchBinding.param.type !== 'Identifier') {
        ctx.dispatch.lowerPattern(ctx, catchBinding.param, catchBinding.slot, catchScope);
      }
    }
    const catchBody = asNode(handler!.body);
    if (catchBody !== undefined) lowerStatement(ctx, catchBody);
    const lastCatchId = ctx.blocks[ctx.blocks.length - 1]!.id;
    if (ctx.reachable) {
      if (finallyAction !== undefined) ctx.runActionOnce(finallyAction);
      ctx.terminate({ op: 'JMP', targetBlock: afterBlock.id });
    }
    if (finallyAction !== undefined) {
      ctx.abruptStack.pop();
      if (rethrowBlock !== undefined) {
        const exceptionSlot = ctx.alloc();
        ctx.exceptions.push({
          tryStartBlock: catchBlock.id,
          tryEndBlock: lastCatchId,
          catchBlock: rethrowBlock.id,
          catchSlot: exceptionSlot,
          finallyBlock: null,
        });
        ctx.lowerRethrowBlock(rethrowBlock, finallyAction, exceptionSlot);
      }
    }
  }

  ctx.current = afterBlock;
  ctx.reachable = true;
}

/** Allocates the slot that receives the thrown value for the handler. */
function bindCatchBlock(
  ctx: LowerContext,
  handler: AstNode,
): { slot: number; param: AstNode | undefined } | null {
  const param = asNode(handler.param);
  if (param === undefined) return null;
  const catchScope = ctx.scopeAt(handler, 'catch');
  if (catchScope === undefined) {
    throw new UnsupportedSyntaxError(handler.type, startOf(handler), 'missing catch scope');
  }
  if (param.type === 'Identifier') {
    const binding = ctx.bindingByName(catchScope, String(param.name));
    if (binding === undefined) {
      throw new UnsupportedSyntaxError(handler.type, startOf(handler), 'missing catch binding');
    }
    return { slot: ctx.slotFor(binding), param };
  }
  // A pattern keeps the raw thrown value here; the handler prologue destructures it.
  return { slot: ctx.alloc(), param };
}

function lowerIf(ctx: LowerContext, node: AstNode): void {
  const test = ctx.dispatch.lowerExpression(ctx, asNode(node.test)!);
  const thenBlock = ctx.createBlock();
  const elseBlock = ctx.createBlock();
  const joinBlock = ctx.createBlock();
  ctx.terminate({
    op: 'JMP_IF_FALSE',
    condSlot: test,
    thenBlock: thenBlock.id,
    elseBlock: elseBlock.id,
  });

  ctx.current = thenBlock;
  ctx.reachable = true;
  const consequent = asNode(node.consequent);
  if (consequent !== undefined) lowerStatement(ctx, consequent);
  const thenFalls = ctx.reachable;
  if (thenFalls) ctx.terminate({ op: 'JMP', targetBlock: joinBlock.id });

  ctx.current = elseBlock;
  ctx.reachable = true;
  const alternate = asNode(node.alternate);
  if (alternate !== undefined) lowerStatement(ctx, alternate);
  const elseFalls = ctx.reachable;
  if (elseFalls) ctx.terminate({ op: 'JMP', targetBlock: joinBlock.id });

  ctx.current = joinBlock;
  ctx.reachable = thenFalls || elseFalls;
}

/**
 * `switch` evaluates the discriminant once, then tests cases in source order.
 * Bodies share one block scope and fall through to the next body in source
 * order, matching the spec's jump table shape.
 */
function lowerSwitch(ctx: LowerContext, node: AstNode, labels: readonly string[] = []): void {
  const discriminant = ctx.dispatch.lowerExpression(ctx, asNode(node.discriminant)!);
  const previousScope = ctx.currentScopeId;
  const switchScope = ctx.scopeAt(node, 'block');
  if (switchScope !== undefined) {
    ctx.currentScopeId = switchScope;
    ctx.initializeScope(switchScope);
  }

  const cases = asNodes(node.cases);
  const testBlocks = cases.map(() => ctx.createBlock());
  const bodyBlocks = cases.map(() => ctx.createBlock());
  const exitBlock = ctx.createBlock();

  // The default body is the fallback target; every test still runs when it sits
  // before or after the default case.
  let defaultBlock = exitBlock.id;
  for (let index = 0; index < cases.length; index++) {
    if (asNode(cases[index]!.test) === undefined) {
      defaultBlock = bodyBlocks[index]!.id;
      break;
    }
  }

  if (testBlocks.length === 0) {
    ctx.terminate({ op: 'JMP', targetBlock: exitBlock.id });
  } else {
    ctx.terminate({ op: 'JMP', targetBlock: testBlocks[0]!.id });
  }

  for (let index = 0; index < cases.length; index++) {
    ctx.current = testBlocks[index]!;
    ctx.reachable = true;
    const nextBlock = index + 1 < cases.length ? testBlocks[index + 1]!.id : defaultBlock;
    const test = asNode(cases[index]!.test);
    if (test === undefined) {
      ctx.terminate({ op: 'JMP', targetBlock: nextBlock });
      continue;
    }
    const value = ctx.dispatch.lowerExpression(ctx, test);
    const equal = ctx.alloc();
    ctx.emit({ op: 'SEQ', dst: equal, a: discriminant, b: value });
    ctx.terminate({
      op: 'JMP_IF_FALSE',
      condSlot: equal,
      thenBlock: bodyBlocks[index]!.id,
      elseBlock: nextBlock,
    });
  }

  ctx.pushJumpTarget({
    labels,
    kind: 'switch',
    breakBlock: exitBlock.id,
    continueBlock: null,
  });
  for (let index = 0; index < cases.length; index++) {
    ctx.current = bodyBlocks[index]!;
    ctx.reachable = true;
    for (const statement of asNodes(cases[index]!.consequent)) {
      if (!ctx.reachable) break;
      lowerStatement(ctx, statement);
    }
    if (ctx.reachable) {
      const nextBlock = index + 1 < cases.length ? bodyBlocks[index + 1]!.id : exitBlock.id;
      ctx.terminate({ op: 'JMP', targetBlock: nextBlock });
    }
  }
  ctx.popJumpTarget();

  ctx.current = exitBlock;
  ctx.reachable = true;
  ctx.currentScopeId = previousScope;
}

/**
 * Chains of labels are peeled onto one target. Iteration statements and
 * `switch` accept the labels directly; any other statement gets its own exit.
 */
function lowerLabeled(ctx: LowerContext, node: AstNode): void {
  const labels: string[] = [];
  let inner = node;
  while (inner.type === 'LabeledStatement') {
    const label = asNode(inner.label);
    if (label !== undefined) labels.push(String(label.name));
    const body = asNode(inner.body);
    if (body === undefined) {
      throw new UnsupportedSyntaxError(inner.type, startOf(inner), 'missing labeled statement');
    }
    inner = body;
  }

  switch (inner.type) {
    case 'WhileStatement':
      lowerWhile(ctx, inner, labels);
      return;
    case 'DoWhileStatement':
      lowerDoWhile(ctx, inner, labels);
      return;
    case 'ForStatement':
      lowerFor(ctx, inner, labels);
      return;
    case 'ForOfStatement':
      ctx.dispatch.lowerForOf(ctx, inner, labels);
      return;
    case 'SwitchStatement':
      lowerSwitch(ctx, inner, labels);
      return;
    default: {
      const exitBlock = ctx.createBlock();
      ctx.pushJumpTarget({
        labels,
        kind: 'label',
        breakBlock: exitBlock.id,
        continueBlock: null,
      });
      lowerStatement(ctx, inner);
      ctx.popJumpTarget();
      if (ctx.reachable) ctx.terminate({ op: 'JMP', targetBlock: exitBlock.id });
      ctx.current = exitBlock;
      ctx.reachable = true;
    }
  }
}

function lowerWhile(ctx: LowerContext, node: AstNode, labels: readonly string[] = []): void {
  const testBlock = ctx.createBlock();
  const bodyBlock = ctx.createBlock();
  const exitBlock = ctx.createBlock();
  ctx.terminate({ op: 'JMP', targetBlock: testBlock.id });

  ctx.current = testBlock;
  ctx.reachable = true;
  const test = ctx.dispatch.lowerExpression(ctx, asNode(node.test)!);
  ctx.terminate({
    op: 'JMP_IF_FALSE',
    condSlot: test,
    thenBlock: bodyBlock.id,
    elseBlock: exitBlock.id,
  });

  ctx.current = bodyBlock;
  ctx.reachable = true;
  ctx.pushJumpTarget({
    labels,
    kind: 'loop',
    breakBlock: exitBlock.id,
    continueBlock: testBlock.id,
  });
  const body = asNode(node.body);
  if (body !== undefined) lowerStatement(ctx, body);
  ctx.popJumpTarget();
  if (ctx.reachable) ctx.terminate({ op: 'JMP', targetBlock: testBlock.id });

  ctx.current = exitBlock;
  ctx.reachable = true;
}

function lowerDoWhile(ctx: LowerContext, node: AstNode, labels: readonly string[] = []): void {
  const bodyBlock = ctx.createBlock();
  const testBlock = ctx.createBlock();
  const exitBlock = ctx.createBlock();
  ctx.terminate({ op: 'JMP', targetBlock: bodyBlock.id });

  ctx.current = bodyBlock;
  ctx.reachable = true;
  ctx.pushJumpTarget({
    labels,
    kind: 'loop',
    breakBlock: exitBlock.id,
    continueBlock: testBlock.id,
  });
  const body = asNode(node.body);
  if (body !== undefined) lowerStatement(ctx, body);
  ctx.popJumpTarget();
  if (ctx.reachable) ctx.terminate({ op: 'JMP', targetBlock: testBlock.id });

  ctx.current = testBlock;
  ctx.reachable = true;
  const test = ctx.dispatch.lowerExpression(ctx, asNode(node.test)!);
  ctx.terminate({
    op: 'JMP_IF_FALSE',
    condSlot: test,
    thenBlock: bodyBlock.id,
    elseBlock: exitBlock.id,
  });

  ctx.current = exitBlock;
  ctx.reachable = true;
}

function lowerFor(ctx: LowerContext, node: AstNode, labels: readonly string[] = []): void {
  const previousScope = ctx.currentScopeId;
  const loopScope = ctx.scopeAt(node, 'block');
  if (loopScope !== undefined) {
    ctx.currentScopeId = loopScope;
    ctx.initializeScope(loopScope);
  }

  const init = asNode(node.init);
  if (init !== undefined) {
    if (init.type === 'VariableDeclaration') ctx.dispatch.lowerVariableDeclaration(ctx, init);
    else ctx.dispatch.lowerExpression(ctx, init);
  }

  const testBlock = ctx.createBlock();
  const bodyBlock = ctx.createBlock();
  const copyBlock = ctx.createBlock();
  const updateBlock = ctx.createBlock();
  const exitBlock = ctx.createBlock();
  ctx.terminate({ op: 'JMP', targetBlock: testBlock.id });

  ctx.current = testBlock;
  ctx.reachable = true;
  const test = asNode(node.test);
  if (test === undefined) {
    ctx.terminate({ op: 'JMP', targetBlock: bodyBlock.id });
  } else {
    const value = ctx.dispatch.lowerExpression(ctx, test);
    ctx.terminate({
      op: 'JMP_IF_FALSE',
      condSlot: value,
      thenBlock: bodyBlock.id,
      elseBlock: exitBlock.id,
    });
  }

  ctx.current = bodyBlock;
  ctx.reachable = true;
  ctx.pushJumpTarget({
    labels,
    kind: 'loop',
    breakBlock: exitBlock.id,
    continueBlock: copyBlock.id,
  });
  const body = asNode(node.body);
  if (body !== undefined) lowerStatement(ctx, body);
  ctx.popJumpTarget();
  if (ctx.reachable) ctx.terminate({ op: 'JMP', targetBlock: copyBlock.id });

  // Per-iteration bindings get a fresh cell holding the pre-update value, so
  // closures captured in the body keep the value they saw.
  ctx.current = copyBlock;
  ctx.reachable = true;
  if (loopScope !== undefined) {
    for (const binding of ctx.scopes.bindings) {
      if (binding.scopeId !== loopScope || !binding.perIteration) continue;
      const cell = ctx.cellSlots.get(binding.id);
      if (cell === undefined) continue;
      const value = ctx.alloc();
      ctx.emit({ op: 'CELL_GET', dst: value, cellSlot: cell });
      ctx.emit({ op: 'CELL_NEW', dst: cell, initSrc: value });
    }
  }
  ctx.terminate({ op: 'JMP', targetBlock: updateBlock.id });

  ctx.current = updateBlock;
  ctx.reachable = true;
  const update = asNode(node.update);
  if (update !== undefined) ctx.dispatch.lowerExpression(ctx, update);
  ctx.terminate({ op: 'JMP', targetBlock: testBlock.id });

  ctx.current = exitBlock;
  ctx.reachable = true;
  ctx.currentScopeId = previousScope;
}
