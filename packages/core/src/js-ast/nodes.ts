/**
 * Hygienic JS AST (`V2-1`). Plain tagged unions so the tree maps 1:1 to Rust
 * enums and never depends on string concatenation for structure.
 */

export type SymId = number & { readonly __brand: 'SymId' };

export interface JsId {
  readonly kind: 'id';
  readonly sym: SymId;
}
export interface JsGlobal {
  readonly kind: 'global';
  readonly name: string;
}
export interface JsRawProp {
  readonly kind: 'raw_prop';
  readonly obj: JsExpr;
  readonly prop: string;
}
export interface JsIndex {
  readonly kind: 'index';
  readonly obj: JsExpr;
  readonly index: JsExpr;
}
export interface JsLit {
  readonly kind: 'lit';
  readonly value: string | number | boolean | null | bigint | undefined;
}
export interface JsArray {
  readonly kind: 'array';
  readonly elements: readonly JsExpr[];
}
export interface JsObject {
  readonly kind: 'object';
  readonly props: readonly { readonly key: string; readonly value: JsExpr }[];
}
export interface JsUnary {
  readonly kind: 'unary';
  readonly op: '!' | '~' | '+' | '-' | 'typeof' | 'void';
  readonly arg: JsExpr;
}
export interface JsBin {
  readonly kind: 'bin';
  readonly op: string;
  readonly left: JsExpr;
  readonly right: JsExpr;
}
export interface JsCond {
  readonly kind: 'cond';
  readonly test: JsExpr;
  readonly cons: JsExpr;
  readonly alt: JsExpr;
}
export interface JsAssign {
  readonly kind: 'assign';
  readonly op: '=' | '+=' | '-=' | '|=' | '^=' | '??=';
  readonly target: JsExpr;
  readonly value: JsExpr;
}
export interface JsCall {
  readonly kind: 'call';
  readonly callee: JsExpr;
  readonly args: readonly JsExpr[];
}
export interface JsNew {
  readonly kind: 'new';
  readonly callee: JsExpr;
  readonly args: readonly JsExpr[];
}
export interface JsFn {
  readonly kind: 'fn';
  readonly params: readonly SymId[];
  readonly rest?: SymId;
  readonly name?: string;
  readonly body: readonly JsStmt[];
  readonly isArrow?: boolean;
  readonly isGenerator?: boolean;
}
export interface JsFnDecl {
  readonly kind: 'fn_decl';
  readonly name: string;
  readonly params: readonly SymId[];
  readonly rest?: SymId;
  readonly body: readonly JsStmt[];
}
export interface JsSeq {
  readonly kind: 'seq';
  readonly exprs: readonly JsExpr[];
}
export interface JsRegexp {
  readonly kind: 'regexp';
  readonly pattern: string;
  readonly flags: string;
}

export type JsExpr =
  | JsId
  | JsGlobal
  | JsRawProp
  | JsIndex
  | JsLit
  | JsArray
  | JsObject
  | JsUnary
  | JsBin
  | JsCond
  | JsAssign
  | JsCall
  | JsNew
  | JsFn
  | JsSeq
  | JsRegexp;

export interface JsDecl {
  readonly kind: 'decl';
  readonly declKind: 'const' | 'let';
  readonly bindings: readonly { readonly sym: SymId; readonly init?: JsExpr }[];
}
export interface JsExprStmt {
  readonly kind: 'expr';
  readonly expr: JsExpr;
}
export interface JsBlock {
  readonly kind: 'block';
  readonly stmts: readonly JsStmt[];
}
export interface JsIf {
  readonly kind: 'if';
  readonly test: JsExpr;
  readonly cons: readonly JsStmt[];
  readonly alt?: readonly JsStmt[];
}
export interface JsForInf {
  readonly kind: 'for_inf';
  readonly body: readonly JsStmt[];
}
export interface JsForRange {
  readonly kind: 'for_range';
  readonly iterSym: SymId;
  readonly init: JsExpr;
  readonly test: JsExpr;
  readonly step: JsExpr;
  readonly body: readonly JsStmt[];
}
export interface JsWhile {
  readonly kind: 'while';
  readonly test: JsExpr;
  readonly body: readonly JsStmt[];
}
export interface JsSwitchCase {
  readonly tests: readonly JsExpr[];
  readonly body: readonly JsStmt[];
}
export interface JsSwitch {
  readonly kind: 'switch';
  readonly disc: JsExpr;
  readonly cases: readonly JsSwitchCase[];
  readonly defaultBody?: readonly JsStmt[];
}
export interface JsTry {
  readonly kind: 'try';
  readonly block: readonly JsStmt[];
  readonly catchParam?: SymId;
  readonly catchBlock?: readonly JsStmt[];
  readonly finalizer?: readonly JsStmt[];
}
export interface JsReturn {
  readonly kind: 'return';
  readonly arg?: JsExpr;
}
export interface JsThrow {
  readonly kind: 'throw';
  readonly arg: JsExpr;
}
export interface JsBreak {
  readonly kind: 'break';
}
export interface JsContinue {
  readonly kind: 'continue';
}
export interface JsDebugger {
  readonly kind: 'debugger';
}
export interface JsEmpty {
  readonly kind: 'empty';
}

export type JsStmt =
  | JsDecl
  | JsFnDecl
  | JsExprStmt
  | JsBlock
  | JsIf
  | JsForInf
  | JsForRange
  | JsWhile
  | JsSwitch
  | JsTry
  | JsReturn
  | JsThrow
  | JsBreak
  | JsContinue
  | JsDebugger
  | JsEmpty;
