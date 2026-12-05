export type ConstantValue =
  | { kind: 'null' }
  | { kind: 'undefined' }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'number'; value: number }
  | { kind: 'bigint'; value: string }
  | { kind: 'string'; value: string }
  | { kind: 'regexp'; pattern: string; flags: string };

export type IrOp =
  // 3.1 Constants, Moves, Globals, Lexical Cells
  | { op: 'CONST'; dst: number; constIdx: number }
  | { op: 'MOV'; dst: number; src: number }
  | { op: 'LOAD_UNINIT'; dst: number }
  | { op: 'CHECK_TDZ'; src: number }
  | { op: 'LOAD_GLOBAL'; dst: number; nameConstIdx: number }
  | { op: 'TYPEOF_GLOBAL'; dst: number; nameConstIdx: number }
  | { op: 'STORE_GLOBAL'; nameConstIdx: number; src: number }
  | { op: 'CELL_NEW'; dst: number; initSrc: number }
  | { op: 'CELL_GET'; dst: number; cellSlot: number }
  | { op: 'CELL_SET'; cellSlot: number; src: number }
  // 3.2 Arithmetic, Bitwise, Comparison
  | { op: 'ADD_ANY'; dst: number; a: number; b: number }
  | { op: 'ADD_I32'; dst: number; a: number; b: number }
  | { op: 'SUB_I32'; dst: number; a: number; b: number }
  | { op: 'MUL_I32'; dst: number; a: number; b: number }
  | { op: 'IMUL32'; dst: number; a: number; b: number }
  | { op: 'SUB_ANY'; dst: number; a: number; b: number }
  | { op: 'MUL_ANY'; dst: number; a: number; b: number }
  | { op: 'DIV_ANY'; dst: number; a: number; b: number }
  | { op: 'MOD_ANY'; dst: number; a: number; b: number }
  | { op: 'POW_ANY'; dst: number; a: number; b: number }
  | { op: 'BIT_AND'; dst: number; a: number; b: number }
  | { op: 'BIT_OR'; dst: number; a: number; b: number }
  | { op: 'BIT_XOR'; dst: number; a: number; b: number }
  | { op: 'SHL'; dst: number; a: number; b: number }
  | { op: 'SHR'; dst: number; a: number; b: number }
  | { op: 'USHR'; dst: number; a: number; b: number }
  | { op: 'EQ'; dst: number; a: number; b: number }
  | { op: 'NEQ'; dst: number; a: number; b: number }
  | { op: 'SEQ'; dst: number; a: number; b: number }
  | { op: 'SNEQ'; dst: number; a: number; b: number }
  | { op: 'LT'; dst: number; a: number; b: number }
  | { op: 'LTE'; dst: number; a: number; b: number }
  | { op: 'GT'; dst: number; a: number; b: number }
  | { op: 'GTE'; dst: number; a: number; b: number }
  | { op: 'IN'; dst: number; key: number; obj: number }
  | { op: 'NEG'; dst: number; src: number }
  | { op: 'POS'; dst: number; src: number }
  | { op: 'NOT'; dst: number; src: number }
  | { op: 'BIT_NOT'; dst: number; src: number }
  | { op: 'TYPEOF'; dst: number; src: number }
  | { op: 'VOID'; dst: number; src: number }
  | { op: 'INC'; target: number }
  | { op: 'DEC'; target: number }
  | { op: 'POST_INC'; dst: number; target: number }
  | { op: 'POST_DEC'; dst: number; target: number }
  // 3.3 Objects, Arrays, Properties
  | { op: 'OBJ_NEW'; dst: number }
  | { op: 'ARR_NEW'; dst: number; count: number; startSlot: number }
  | { op: 'ARR_PUSH'; array: number; src: number }
  | { op: 'OBJ_SPREAD'; obj: number; src: number }
  | { op: 'GET_PROP'; dst: number; obj: number; key: number }
  | { op: 'SET_PROP'; obj: number; key: number; val: number }
  | { op: 'DEL_PROP'; dst: number; obj: number; key: number }
  // 3.4 Functions, Calls, Context
  | { op: 'GET_THIS'; dst: number }
  | { op: 'GET_ARGS'; dst: number }
  | { op: 'REQUIRE_OBJECT'; src: number }
  | { op: 'MAKE_CLOSURE'; dst: number; fnId: number; cellCount: number; cellStartSlot: number }
  | { op: 'CALL'; dst: number; callee: number; argCount: number; argStartSlot: number }
  | { op: 'CALL_DIRECT'; dst: number; fnId: number; argCount: number; argStartSlot: number }
  | { op: 'MAKE_FUNCTION'; dst: number; fnId: number }
  | {
      op: 'CALL_METHOD';
      dst: number;
      obj: number;
      key: number;
      argCount: number;
      argStartSlot: number;
      /** Lowered unshadowed `Math.imul(a, b)` (`V2-8d`); profile decides the opcode. */
      intrinsic?: 'math.imul';
    }
  | { op: 'NEW'; dst: number; ctor: number; argCount: number; argStartSlot: number }
  | { op: 'CALL_ARGS'; dst: number; callee: number; thisVal: number; args: number }
  | { op: 'NEW_ARGS'; dst: number; ctor: number; args: number }
  | { op: 'SUPER_CALL_ARGS'; dst: number; args: number }
  | { op: 'MAKE_CLASS'; dst: number; ctor: number; parent: number; nameConstIdx: number }
  | { op: 'GET_SUPER'; dst: number; key: number }
  | { op: 'CALL_SUPER'; dst: number; key: number; argCount: number; argStartSlot: number }
  | { op: 'SUPER_CALL'; dst: number; argCount: number; argStartSlot: number }
  | { op: 'SET_THIS'; src: number }
  | { op: 'SET_HOME'; closure: number; home: number }
  | { op: 'REST_ARGS'; dst: number; start: number }
  | { op: 'ARRAY_REST'; dst: number; src: number; start: number }
  | { op: 'OBJECT_REST'; dst: number; src: number; exclusions: number };

export type IrTerminator =
  | { op: 'JMP'; targetBlock: number }
  | { op: 'JMP_IF_FALSE'; condSlot: number; thenBlock: number; elseBlock: number }
  | { op: 'MESH_JUMP'; targetNodeId: number; targetBlock: number }
  | { op: 'RET'; valSlot: number }
  | { op: 'THROW'; errSlot: number }
  | { op: 'AWAIT'; dstSlot: number; promiseSlot: number; resumeBlock: number }
  | { op: 'END_FINALLY'; nextBlock: number };

export interface BasicBlock {
  id: number;
  loopDepth: number;
  isHotLoop: boolean;
  ops: IrOp[];
  terminator: IrTerminator;
}

export interface ExceptionEntry {
  tryStartBlock: number;
  tryEndBlock: number;
  catchBlock: number | null;
  catchSlot: number | null;
  finallyBlock: number | null;
  /**
   * Mesh node that owns `catchBlock` when it differs from the node whose try
   * range this entry covers. Absent for single-node functions.
   */
  catchNodeId?: number;
}

export interface FunctionIR {
  id: number;
  name: string;
  strict: boolean;
  isAsync: boolean;
  isArrow: boolean;
  usesArguments: boolean;
  isMappedArguments: boolean;
  paramCount: number;
  totalParams: number;
  localCount: number;
  capturedCells: number[];
  blocks: BasicBlock[];
  exceptions: ExceptionEntry[];
}

export interface ModuleIR {
  sourceType: 'module' | 'script';
  strict: boolean;
  constants: ConstantValue[];
  functions: FunctionIR[];
  /**
   * Named entry points (`V2-2`). Full mode leaves this absent and uses function
   * 0; selective mode lists each `"use vmify"` target so the host stubs can call
   * its lowered function directly.
   */
  entries?: readonly ModuleEntry[];
}

export interface ModuleEntry {
  readonly key: string;
  readonly fnId: number;
}
