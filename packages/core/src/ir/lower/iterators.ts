import { asNode, asNodes, startOf, type AstNode } from '../ast.js';
import { UnsupportedSyntaxError, type AbruptAction, type LowerContext } from './context.js';

/**
 * `for (x of iterable)` and `for await (x of iterable)`.
 *
 * The iterator is obtained once; `next()` is looked up through `CALL_METHOD`
 * on every step. `for await` awaits each step and, on the sync fallback,
 * awaits the yielded value like `AsyncFromSyncIterator`. Abrupt exits close
 * the iterator via `iterator.return()`.
 */
export function lowerForOf(ctx: LowerContext, node: AstNode, labels: readonly string[] = []): void {
  const isAwait = node.await === true;
  if (isAwait && !ctx.isAsync) {
    throw new UnsupportedSyntaxError(node.type, startOf(node), 'for await outside an async function');
  }
  const right = asNode(node.right);
  const left = asNode(node.left);
  if (right === undefined || left === undefined) {
    throw new UnsupportedSyntaxError(node.type, startOf(node), 'for-of needs a head and an iterable');
  }

  const previousScope = ctx.currentScopeId;
  const loopScope = ctx.scopeAt(node, 'block');
  // The head bindings exist in TDZ while the iterable expression runs, so
  // `for (const x of [x])` throws like native code.
  if (loopScope !== undefined) ctx.initializeScope(loopScope);
  const iterable = ctx.dispatch.lowerExpression(ctx, right);

  let iterator: number;
  let syncFallback: number | null = null;
  if (isAwait) {
    const selected = lowerAsyncIterator(ctx, iterable);
    iterator = selected.iterator;
    syncFallback = selected.syncFallback;
  } else {
    iterator = lowerSyncIterator(ctx, iterable);
  }

  // Falsy until an iterator close starts; the throw handler checks it so a
  // close that throws is never retried.
  const closeState = ctx.alloc();
  ctx.emit({
    op: 'CONST',
    dst: closeState,
    constIdx: ctx.module.addConstant({ kind: 'boolean', value: false }),
  });

  const testBlock = ctx.createBlock();
  const bodyBlock = ctx.createBlock();
  const exitBlock = ctx.createBlock();
  ctx.terminate({ op: 'JMP', targetBlock: testBlock.id });

  ctx.current = testBlock;
  ctx.reachable = true;
  const step = ctx.alloc();
  ctx.emit({
    op: 'CALL_METHOD',
    dst: step,
    obj: iterator,
    key: ctx.constantSlot({ kind: 'string', value: 'next' }),
    argCount: 0,
    argStartSlot: ctx.contiguous([]),
  });
  // `for await` awaits the result of `next()` for async and sync iterators.
  const resolved = isAwait ? ctx.awaitSlot(step) : step;
  const done = ctx.alloc();
  ctx.emit({
    op: 'GET_PROP',
    dst: done,
    obj: resolved,
    key: ctx.constantSlot({ kind: 'string', value: 'done' }),
  });
  ctx.terminate({
    op: 'JMP_IF_FALSE',
    condSlot: done,
    thenBlock: exitBlock.id,
    elseBlock: bodyBlock.id,
  });

  ctx.current = bodyBlock;
  ctx.reachable = true;
  const element = ctx.alloc();
  ctx.emit({
    op: 'GET_PROP',
    dst: element,
    obj: resolved,
    key: ctx.constantSlot({ kind: 'string', value: 'value' }),
  });
  const elementValue =
    syncFallback === null ? element : ctx.awaitIfSync(element, syncFallback);
  ctx.currentScopeId = loopScope ?? previousScope;
  lowerForOfHead(ctx, left, elementValue, loopScope);

  const close: AbruptAction = { kind: 'close', iterator, isAsync: isAwait, closeState };
  const actionDepth = ctx.abruptStack.length;
  ctx.abruptStack.push(close);
  ctx.pushJumpTarget({
    labels,
    kind: 'loop',
    breakBlock: exitBlock.id,
    continueBlock: testBlock.id,
    actionDepth,
    continueDepth: actionDepth + 1,
  });
  const body = asNode(node.body);
  if (body !== undefined) ctx.dispatch.lowerStatement(ctx, body);
  ctx.popJumpTarget();
  ctx.abruptStack.pop();
  if (ctx.reachable) ctx.terminate({ op: 'JMP', targetBlock: testBlock.id });

  // A throw from the head or body closes the iterator. `next()` runs in the
  // test block, outside this range, and must not close (native behavior).
  const bodyLastId = ctx.blocks[ctx.blocks.length - 1]!.id;
  const closeCatch = ctx.createBlock();
  const skipBlock = ctx.createBlock();
  const closeBlock = ctx.createBlock();
  const exceptionSlot = ctx.alloc();
  ctx.exceptions.push({
    tryStartBlock: bodyBlock.id,
    tryEndBlock: bodyLastId,
    catchBlock: closeCatch.id,
    catchSlot: exceptionSlot,
    finallyBlock: null,
  });
  ctx.current = closeCatch;
  ctx.reachable = true;
  // A close that throws on the normal path can land here; `closeState` keeps
  // `return()` from being called a second time.
  ctx.terminate({
    op: 'JMP_IF_FALSE',
    condSlot: closeState,
    thenBlock: skipBlock.id,
    elseBlock: closeBlock.id,
  });
  ctx.current = closeBlock;
  ctx.reachable = true;
  lowerIteratorCloseSwallowing(ctx, iterator, isAwait, closeState);
  ctx.terminate({ op: 'JMP', targetBlock: skipBlock.id });
  ctx.current = skipBlock;
  ctx.reachable = true;
  ctx.terminate({ op: 'THROW', errSlot: exceptionSlot });

  ctx.current = exitBlock;
  ctx.reachable = true;
  ctx.currentScopeId = previousScope;
}

/** Loads the `Symbol` constructor into a fresh slot. */
function loadSymbolGlobal(ctx: LowerContext): number {
  const slot = ctx.alloc();
  ctx.emit({
    op: 'LOAD_GLOBAL',
    dst: slot,
    nameConstIdx: ctx.module.addConstant({ kind: 'string', value: 'Symbol' }),
  });
  return slot;
}

/** `iterable[Symbol.iterator]()` for `for-of`. */
function lowerSyncIterator(ctx: LowerContext, iterable: number): number {
  const builtinSymbol = loadSymbolGlobal(ctx);
  const iteratorKey = ctx.alloc();
  ctx.emit({
    op: 'GET_PROP',
    dst: iteratorKey,
    obj: builtinSymbol,
    key: ctx.constantSlot({ kind: 'string', value: 'iterator' }),
  });
  const iterator = ctx.alloc();
  ctx.emit({
    op: 'CALL_METHOD',
    dst: iterator,
    obj: iterable,
    key: iteratorKey,
    argCount: 0,
    argStartSlot: ctx.contiguous([]),
  });
  return iterator;
}

/**
 * Picks `iterable[Symbol.asyncIterator]()` when present and otherwise falls
 * back to `Symbol.iterator`. The fallback flag drives the extra value await
 * that `AsyncFromSyncIterator` performs.
 */
function lowerAsyncIterator(
  ctx: LowerContext,
  iterable: number,
): { iterator: number; syncFallback: number } {
  const builtinSymbol = loadSymbolGlobal(ctx);
  const asyncKey = ctx.alloc();
  ctx.emit({
    op: 'GET_PROP',
    dst: asyncKey,
    obj: builtinSymbol,
    key: ctx.constantSlot({ kind: 'string', value: 'asyncIterator' }),
  });
  const asyncMethod = ctx.alloc();
  ctx.emit({ op: 'GET_PROP', dst: asyncMethod, obj: iterable, key: asyncKey });
  const isNull = ctx.alloc();
  ctx.emit({
    op: 'EQ',
    dst: isNull,
    a: asyncMethod,
    b: ctx.constantSlot({ kind: 'null' }),
  });

  const emptyArgs = ctx.alloc();
  ctx.emit({ op: 'ARR_NEW', dst: emptyArgs, count: 0, startSlot: ctx.contiguous([]) });
  const iterator = ctx.alloc();
  const syncFallback = ctx.alloc();
  const syncBlock = ctx.createBlock();
  const asyncBlock = ctx.createBlock();
  const mergeBlock = ctx.createBlock();
  ctx.terminate({
    op: 'JMP_IF_FALSE',
    condSlot: isNull,
    thenBlock: syncBlock.id,
    elseBlock: asyncBlock.id,
  });

  ctx.current = syncBlock;
  ctx.reachable = true;
  const syncKey = ctx.alloc();
  ctx.emit({
    op: 'GET_PROP',
    dst: syncKey,
    obj: builtinSymbol,
    key: ctx.constantSlot({ kind: 'string', value: 'iterator' }),
  });
  const syncMethod = ctx.alloc();
  ctx.emit({ op: 'GET_PROP', dst: syncMethod, obj: iterable, key: syncKey });
  ctx.emit({
    op: 'CALL_ARGS',
    dst: iterator,
    callee: syncMethod,
    thisVal: iterable,
    args: emptyArgs,
  });
  ctx.emit({
    op: 'CONST',
    dst: syncFallback,
    constIdx: ctx.module.addConstant({ kind: 'boolean', value: true }),
  });
  ctx.terminate({ op: 'JMP', targetBlock: mergeBlock.id });

  ctx.current = asyncBlock;
  ctx.reachable = true;
  ctx.emit({
    op: 'CALL_ARGS',
    dst: iterator,
    callee: asyncMethod,
    thisVal: iterable,
    args: emptyArgs,
  });
  ctx.emit({
    op: 'CONST',
    dst: syncFallback,
    constIdx: ctx.module.addConstant({ kind: 'boolean', value: false }),
  });
  ctx.terminate({ op: 'JMP', targetBlock: mergeBlock.id });

  ctx.current = mergeBlock;
  ctx.reachable = true;
  return { iterator, syncFallback };
}

/**
 * Calls `iterator.return()` for an abrupt loop exit. A missing method is a
 * no-op; `for await` awaits the result. Normal exits additionally require an
 * object result, which `REQUIRE_OBJECT` enforces.
 */
export function lowerIteratorClose(
  ctx: LowerContext,
  iterator: number,
  isAsync: boolean,
  closeState: number,
  ignoreErrors: boolean,
): void {
  // Mark the close as started before lookup so a throwing getter or call is
  // never followed by a second attempt from the loop's throw handler.
  ctx.emit({
    op: 'CONST',
    dst: closeState,
    constIdx: ctx.module.addConstant({ kind: 'boolean', value: true }),
  });
  const method = ctx.alloc();
  ctx.emit({
    op: 'GET_PROP',
    dst: method,
    obj: iterator,
    key: ctx.constantSlot({ kind: 'string', value: 'return' }),
  });
  const isNull = ctx.alloc();
  ctx.emit({ op: 'EQ', dst: isNull, a: method, b: ctx.constantSlot({ kind: 'null' }) });

  const skipBlock = ctx.createBlock();
  const callBlock = ctx.createBlock();
  const mergeBlock = ctx.createBlock();
  ctx.terminate({
    op: 'JMP_IF_FALSE',
    condSlot: isNull,
    thenBlock: skipBlock.id,
    elseBlock: callBlock.id,
  });

  ctx.current = callBlock;
  ctx.reachable = true;
  const emptyArgs = ctx.alloc();
  ctx.emit({ op: 'ARR_NEW', dst: emptyArgs, count: 0, startSlot: ctx.contiguous([]) });
  const result = ctx.alloc();
  ctx.emit({
    op: 'CALL_ARGS',
    dst: result,
    callee: method,
    thisVal: iterator,
    args: emptyArgs,
  });
  const returned = isAsync ? ctx.awaitSlot(result) : result;
  if (!ignoreErrors) ctx.emit({ op: 'REQUIRE_OBJECT', src: returned });
  ctx.terminate({ op: 'JMP', targetBlock: mergeBlock.id });

  ctx.current = skipBlock;
  ctx.reachable = true;
  ctx.terminate({ op: 'JMP', targetBlock: mergeBlock.id });

  ctx.current = mergeBlock;
  ctx.reachable = true;
}

/**
 * Closes the iterator on the throw path. Errors thrown by `return()` itself are
 * swallowed so the original exception survives.
 */
function lowerIteratorCloseSwallowing(
  ctx: LowerContext,
  iterator: number,
  isAsync: boolean,
  closeState: number,
): void {
  const startId = ctx.current.id;
  lowerIteratorClose(ctx, iterator, isAsync, closeState, true);
  const lastId = ctx.blocks[ctx.blocks.length - 1]!.id;
  const afterBlock = ctx.createBlock();
  ctx.terminate({ op: 'JMP', targetBlock: afterBlock.id });
  const swallowBlock = ctx.createBlock();
  ctx.exceptions.push({
    tryStartBlock: startId,
    tryEndBlock: lastId,
    catchBlock: swallowBlock.id,
    catchSlot: null,
    finallyBlock: null,
  });
  ctx.current = swallowBlock;
  ctx.reachable = true;
  ctx.terminate({ op: 'JMP', targetBlock: afterBlock.id });
  ctx.current = afterBlock;
  ctx.reachable = true;
}

function lowerForOfHead(
  ctx: LowerContext,
  left: AstNode,
  value: number,
  loopScope: number | undefined,
): void {
  if (left.type !== 'VariableDeclaration') {
    // Assignment form: identifiers, members and patterns over existing bindings.
    ctx.dispatch.lowerAssignmentPattern(ctx, left, value);
    return;
  }

  const kind = left.kind;
  if (kind !== 'var' && kind !== 'let' && kind !== 'const') {
    throw new UnsupportedSyntaxError(left.type, startOf(left), `declaration kind ${String(kind)}`);
  }
  const scopeId = kind === 'var' ? ctx.scopeId : (loopScope ?? ctx.currentScopeId);
  for (const declarator of asNodes(left.declarations)) {
    const id = asNode(declarator.id);
    if (id === undefined) {
      throw new UnsupportedSyntaxError(left.type, startOf(left), 'missing for-of binding');
    }
    if (asNode(declarator.init) !== undefined) {
      throw new UnsupportedSyntaxError(left.type, startOf(left), 'for-of binding initializer');
    }
    ctx.dispatch.lowerPattern(ctx, id, value, scopeId, true);
  }
}

/**
 * Appends every value of `source` to `target` through the iterator protocol.
 *
 * Iterating here rather than in the runtime keeps the loop in IR form and
 * avoids a host round-trip per step. Spread never calls `iterator.return()` on
 * exceptions, matching native semantics.
 */
export function appendIterable(ctx: LowerContext, target: number, source: number): void {
  const builtinSymbol = loadSymbolGlobal(ctx);
  const iteratorKey = ctx.alloc();
  ctx.emit({
    op: 'GET_PROP',
    dst: iteratorKey,
    obj: builtinSymbol,
    key: ctx.constantSlot({ kind: 'string', value: 'iterator' }),
  });
  const iterator = ctx.alloc();
  ctx.emit({
    op: 'CALL_METHOD',
    dst: iterator,
    obj: source,
    key: iteratorKey,
    argCount: 0,
    argStartSlot: ctx.contiguous([]),
  });
  const nextKey = ctx.constantSlot({ kind: 'string', value: 'next' });
  const doneKey = ctx.constantSlot({ kind: 'string', value: 'done' });
  const valueKey = ctx.constantSlot({ kind: 'string', value: 'value' });

  const testBlock = ctx.createBlock();
  const bodyBlock = ctx.createBlock();
  const exitBlock = ctx.createBlock();
  ctx.terminate({ op: 'JMP', targetBlock: testBlock.id });

  ctx.current = testBlock;
  ctx.reachable = true;
  const step = ctx.alloc();
  ctx.emit({
    op: 'CALL_METHOD',
    dst: step,
    obj: iterator,
    key: nextKey,
    argCount: 0,
    argStartSlot: ctx.contiguous([]),
  });
  const done = ctx.alloc();
  ctx.emit({ op: 'GET_PROP', dst: done, obj: step, key: doneKey });
  ctx.terminate({
    op: 'JMP_IF_FALSE',
    condSlot: done,
    thenBlock: exitBlock.id,
    elseBlock: bodyBlock.id,
  });

  ctx.current = bodyBlock;
  ctx.reachable = true;
  const value = ctx.alloc();
  ctx.emit({ op: 'GET_PROP', dst: value, obj: step, key: valueKey });
  ctx.emit({ op: 'ARR_PUSH', array: target, src: value });
  ctx.terminate({ op: 'JMP', targetBlock: testBlock.id });

  ctx.current = exitBlock;
  ctx.reachable = true;
}
