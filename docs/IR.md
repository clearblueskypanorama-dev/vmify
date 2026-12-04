# `vmify` 중간 표현(IR) 및 `VmBackend` 계약 명세서

> 본 문서는 컴파일러 프론트엔드와 모든 이종 VM 백엔드(`RegisterBackend`, `StackBackend`, 추후 `WasmBackend`) 사이의 유일한 계약을 정의한다.  
> 근거: [CRITIQUE.md](./CRITIQUE.md) `H-3`, `H-4`, `N-1`, `N-9` / [ADR-0002](./adr/0002-mvp-backend-topology.md)

---

## 1. IR 설계 원칙

1. **단일 중립 CFG IR**: 모든 백엔드는 동일한 `ModuleIR` / `FunctionIR`을 입력으로 받는다.
2. **명시적 모드 및 시맨틱**: `strict` 여부, `isAsync`, `isArrow`, TDZ, `ADD_ANY` vs `ADD_I32` 등 JS 특유의 시맨틱 차이를 IR 레벨에서 명시적으로 인코딩해 백엔드가 추측하지 않도록 한다.
3. **Host-JS 위임 + 정밀 분리**: 일반 동적 JS 연산(`+`, `==`, `in`, `delete`)은 호스트 JS 엔진의 스펙 준수 연산에 위임하되, MBA·정수 슈퍼오퍼레이터 등 타입 민감 변이는 **정수 가드/증명이 완료된 전용 opcode(`ADD_I32` 등)에만** 허용한다.

---

## 2. 모듈 및 함수 IR 구조

```ts
export interface ModuleIR {
  sourceType: 'module' | 'script';
  strict: boolean;                 // 모듈 전체 또는 전역 "use strict" 여부
  constants: ConstantValue[];      // 문자열, 숫자(-0 포함), BigInt, RegExp 리터럴 풀
  functions: FunctionIR[];         // index 0은 full 모드 시 최상위 엔트리
}

export type ConstantValue =
  | { kind: 'null' }
  | { kind: 'undefined' }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'number'; value: number }       // -0은 Object.is(v, -0)로 구분 직렬화
  | { kind: 'bigint'; value: string }       // 10진 문자열로 직렬화 → 런타임 BigInt()
  | { kind: 'string'; value: string }
  | { kind: 'regexp'; pattern: string; flags: string };

export interface FunctionIR {
  id: number;
  name: string;
  strict: boolean;                 // 함수 단위 strict 모드 (ESM·상위 strict 상속 포함)
  isAsync: boolean;
  isArrow: boolean;                // true면 자체 this/arguments 미생성(상위 셀 참조)
  usesArguments: boolean;          // 본문이 arguments를 참조하는지 (GET_ARGS 생성 여부)
  isMappedArguments: boolean;      // sloppy + 단순 파라미터일 때만 true (arguments ↔ 파라미터 연동)
  paramCount: number;              // fn.length용 필수 파라미터 수
  totalParams: number;             // 전체 파라미터 슬롯 수
  localCount: number;              // 로컬 + 임시 가상 레지스터 총 개수
  capturedCells: number[];         // 외부 스코프에서 주입받는 셀 인덱스 매핑
  blocks: BasicBlock[];            // index 0이 진입 블록
  exceptions: ExceptionEntry[];    // 중첩 시 안쪽 try가 앞쪽에 위치 (우선 탐색)
}

export interface BasicBlock {
  id: number;
  loopDepth: number;               // 0: 비-루프, >=1: 자연 루프 내부 깊이
  isHotLoop: boolean;              // Loop-Aware 파티셔너 힌트
  ops: IrOp[];
  terminator: IrTerminator;
}

export interface ExceptionEntry {
  tryStartBlock: number;           // 포함 (inclusive)
  tryEndBlock: number;             // 포함 (inclusive)
  catchBlock: number | null;       // catch 진입 블록 ID
  catchSlot: number | null;        // 예외 객체를 바인딩할 가상 슬롯
  finallyBlock: number | null;     // finally 진입 블록 ID
}
```

`ExceptionEntry[]`는 **선언 형태**이고, 백엔드는 여기서 런타임 조회 구조를 파생한다. 중첩 범위를 매번 선형 탐색하지 않도록 각 블록을 **가장 안쪽** 엔트리에 매핑한 `blockOwner`와, 엔트리마다 바깥 엔트리를 가리키는 `outer`를 만든다. `THROW`는 던진 블록으로 O(1) 조회하고 전파는 `outer`를 따라간다. 블록이 try 경계를 가로지르면(호출·`AWAIT` 포함) 분할한다. 근거는 [VM_REFERENCE.md](./VM_REFERENCE.md) §5.

**매개변수 슬롯 규약:** 프레임은 인자를 슬롯 `0..totalParams-1`에 그대로 복사한다. 매개변수가 전부 단순 식별자면 각 바인딩이 그 슬롯을 직접 쓰고(`paramCount === totalParams`), 패턴이나 기본값이 하나라도 있으면 그 슬롯은 **staging**으로만 쓰고 본문 진입 전에 구조분해해 별도 바인딩 슬롯에 쓴다. 후자에서 `paramCount`는 `fn.length`만 뜻하며 슬롯 수와는 무관하다. 근거는 [VM_REFERENCE.md](./VM_REFERENCE.md) §7.

---

## 3. IR Opcode 의미표 (Semantics Table)

가상 슬롯(Virtual Register)은 `v0, v1, ...`로 표기한다. 모든 명령어의 부수효과 평가 순서는 ECMAScript 좌→우 평가 순서를 따른다.

### 3.1 상수·이동·전역·렉시컬 셀
| Opcode | 피연산자 | 의미 및 엣지 케이스 |
| :--- | :--- | :--- |
| `CONST` | `dst, constIdx` | `slots[dst] = consts[constIdx]`. `-0`과 `NaN` 비트/값 정확히 보존. `regexp` 상수는 백엔드에서 전용 `NEW_REGEXP`(id 86)로 내려 실행 시마다 새 `RegExp` 인스턴스를 생성한다(`lastIndex` 비공유, 핫 `CONST` 무분기). |
| `MOV` | `dst, src` | `slots[dst] = slots[src]`. |
| `LOAD_UNINIT` | `dst` | `slots[dst] = TDZ_SENTINEL` (`let`/`const` 초기화 전 마킹). |
| `CHECK_TDZ` | `src` | `slots[src] === TDZ_SENTINEL`이면 `ReferenceError` 발생. |
| `LOAD_GLOBAL` | `dst, nameConstIdx` | 전역 식별자 읽기. 미선언 식별자면 `ReferenceError`. |
| `TYPEOF_GLOBAL` | `dst, nameConstIdx` | 미선언 전역 식별자에도 `ReferenceError` 없이 `'undefined'` 반환. |
| `STORE_GLOBAL` | `nameConstIdx, src` | `strict === true`이고 전역에 미선언이면 `ReferenceError`; `strict === false`면 `globalThis[name] = slots[src]`. |
| `CELL_NEW` | `dst, initSrc` | 1-슬롯 힙 셀 `[slots[initSrc]]` 생성 후 `slots[dst]`에 저장. |
| `CELL_GET` | `dst, cellSlot` | `slots[dst] = slots[cellSlot][0]`. TDZ 센티넬이면 `ReferenceError`. |
| `CELL_SET` | `cellSlot, src` | `slots[cellSlot][0] = slots[src]`. (`const` 재할당 시 프론트엔드/런타임 `TypeError`) |

### 3.2 산술·비트·비교 연산 (타입 안전 분리)
| Opcode | 피연산자 | 의미 및 엣지 케이스 |
| :--- | :--- | :--- |
| `ADD_ANY` | `dst, a, b` | **호스트 JS `slots[a] + slots[b]` 위임**. `ToPrimitive` 호출 순서, 문자열 연결, `BigInt` 혼합 시 `TypeError`, `-0`, `NaN` 100% 스펙 준수. **MBA 변이 금지.** |
| `ADD_I32` | `dst, a, b` | `(slots[a] + slots[b]) \| 0`. 피연산자가 32비트 정수로 정적 증명되거나 `\| 0` 패턴 하강 시에만 생성. **MBA 변이 및 정수 슈퍼오퍼 허용.** |
| `SUB_ANY` / `MUL_ANY` / `DIV_ANY` / `MOD_ANY` / `POW_ANY` | `dst, a, b` | 호스트 JS `-`, `*`, `/`, `%`, `**` 위임 (`BigInt`, `-0`, `NaN` 준수). |
| `BIT_AND` / `BIT_OR` / `BIT_XOR` / `SHL` / `SHR` / `USHR` | `dst, a, b` | 호스트 JS `&`, `\|`, `^`, `<<`, `>>`, `>>>` 위임. 32비트 정수 결과 확정 시 **경량 MBA 변이 허용** (`BigInt` 가능 경로 제외). |
| `EQ` / `NEQ` | `dst, a, b` | 호스트 JS 추상 동등 `==`, `!=` 위임 (`ToPrimitive`, `null == undefined`, `BigInt == number`). |
| `SEQ` / `SNEQ` | `dst, a, b` | 호스트 JS 엄격 동등 `===`, `!==` 위임 (`NaN !== NaN`, `-0 === +0`). |
| `LT` / `LTE` / `GT` / `GTE` | `dst, a, b` | 호스트 JS 관계 비교 위임. |
| `IN` | `dst, key, obj` | 호스트 JS `slots[key] in slots[obj]` 위임 (프로토타입 체인 탐색, 비객체 시 `TypeError`). |
| `NEG` / `POS` / `NOT` / `BIT_NOT` / `TYPEOF` / `VOID` | `dst, src` | 호스트 JS 단항 연산 위임 (`-0`은 `NEG(0)`으로 정확히 생성). `VOID`는 `src`를 평가한 뒤 `dst`에 `undefined`를 쓴다. |
| `INC` / `DEC` | `target` | `target`을 `ToNumeric`한 뒤 ±1 해서 되쓴다. 전위형이며 식의 값은 새 값이다. `BigInt`는 `BigInt`로 유지하고 `Symbol`은 `TypeError`. |
| `POST_INC` / `POST_DEC` | `dst, target` | `dst`에 `ToNumeric(old)`를, `target`에 새 값을 쓴다. 변환은 **쓰기 전에** 끝나야 하며, 후위 식의 값은 `dst`다. |

### 3.3 객체·배열·프로퍼티
| Opcode | 피연산자 | 의미 및 엣지 케이스 |
| :--- | :--- | :--- |
| `OBJ_NEW` | `dst` | `slots[dst] = {}`. |
| `ARR_NEW` | `dst, count, startSlot` | `slots[dst] = [slots[startSlot], ..., slots[startSlot+count-1]]`. |
| `ARR_PUSH` | `array, src` | `slots[array].push(slots[src])`. spread 인자·원소를 런타임 배열에 덧붙인다. |
| `OBJ_SPREAD` | `obj, src` | `src`의 own enumerable 문자열·심볼 키를 own-key 순서로 `CreateDataProperty` 복사한다. getter는 한 번 실행하고, own `__proto__` 키도 데이터 프로퍼티로 남는다. `null`/`undefined`는 무시한다. |
| `GET_PROP` | `dst, obj, key` | `slots[dst] = slots[obj][slots[key]]` (`null`/`undefined` 시 `TypeError`, getter 실행 재진입 안전). |
| `SET_PROP` | `obj, key, val` | `strict` 모드 런타임에서 `slots[obj][slots[key]] = slots[val]` (읽기 전용·비확장 객체 시 `strict`면 `TypeError`, `sloppy`면 조용히 무시). |
| `DEL_PROP` | `dst, obj, key` | `slots[dst] = delete slots[obj][slots[key]]` (**반환 boolean 보존**; `null`/`undefined`는 `TypeError`, 원시값은 `Object(target)` 박싱 후 삭제해 `delete (1).a === true`와 `strict` `delete "abc"[0]` `TypeError`를 네이티브와 일치). |

### 3.4 함수·호출·컨텍스트
| Opcode | 피연산자 | 의미 및 엣지 케이스 |
| :--- | :--- | :--- |
| `GET_THIS` | `dst` | `strict === true`: `frame.thisVal` 그대로. `strict === false`: `null`/`undefined`면 `globalThis`, 원시값이면 `Object(thisVal)` 박싱. |
| `GET_ARGS` | `dst` | 현재 프레임의 `arguments` 객체를 반환한다. 프레임당 한 번 만들어 캐시하므로 `arguments === arguments`가 성립한다. 모듈 lowering은 항상 strict라 **unmapped**다: 인덱스는 스냅샷이고 `length`는 실제 인자 수, `Symbol.iterator`는 `Array.prototype.values`, `callee`는 `TypeError`를 던지는 접근자다. mapped arguments는 만들지 않는다. |
| `REQUIRE_OBJECT` | `src` | `slots[src]`가 `null`이 아니고 `typeof`가 `object`/`function`이 아니면 `TypeError`. `iterator.return()`의 정상 종료 결과 검사에 쓴다. |
| `MAKE_CLOSURE` | `dst, fnId, cellCount, cellStartSlot` | `FunctionIR[fnId]`와 캡처된 셀을 묶은 **실제 JS 함수**를 만든다. 메타데이터는 `WeakMap`에 두며, 호스트가 호출하면 독립 실행 스택으로 VM에 재진입한다. |
| `CALL` | `dst, callee, argCount, argStartSlot` | `callee`가 VM 함수면 가상 `CallFrame` push(재귀 안전)하며 `frame.newTarget = undefined`로 설정한다. 네이티브면 `callee.apply(undefined, args)`. |
| `CALL_DIRECT` | `dst, fnId, argCount, argStartSlot` | 프런트엔드가 **정적으로 확정한** VM 함수 직접 호출. 동적 `CALL`과 달리 callee 슬롯이 없다. 대상 함수가 재할당되지 않고 최상위 함수 선언임이 증명된 경우에만 생성한다. |
| `CALL_METHOD` | `dst, obj, key, argCount, argStartSlot` | `fn = obj[key]` 조회 후 `fn.apply(obj, args)` (`this` 바인딩 보존). 가상 프레임이면 `frame.newTarget = undefined`. |
| `NEW` | `dst, ctor, argCount, argStartSlot` | `Reflect.construct(ctor, args)` (비생성자 시 `TypeError`). 가상 프레임이면 `frame.newTarget = ctor`. |
| `CALL_ARGS` | `dst, callee, thisVal, args` | 런타임 인자 배열로 호출한다. `callee`가 VM 함수면 `thisVal`을 `this`로 프레임을 push하고(화살표는 클로저의 `this`), 네이티브면 `callee.apply(thisVal, args)`. spread 호출 경로다. |
| `NEW_ARGS` | `dst, ctor, args` | 런타임 인자 배열로 `new`. spread 생성자 호출 경로이며 `NEW`와 같은 생성 규칙을 따른다. |
| `SUPER_CALL_ARGS` | `dst, args` | `super(...args)`. `SUPER_CALL`과 같지만 인자를 런타임 배열에서 읽는다. |
| `MAKE_CLASS` | `dst, ctor, parent, nameConst` | `ctor`(없으면 `null`)·부모 클래스(없으면 `null`)·새 `prototype` 객체를 묶은 `VmClass` 값을 만든다. 부모의 prototype·클래스 값에 프로토타입 체인을 연결하고 `prototype.constructor`는 자기 자신을 가리킨다. |
| `GET_SUPER` | `dst, key` | `Object.getPrototypeOf(frame.home)`에서 `key`를 읽고 receiver는 현재 `thisVal`로 쓴다. `super.prop` 읽기. |
| `CALL_SUPER` | `dst, key, argCount, argStartSlot` | `super.m(...)`. `GET_SUPER`와 같은 조회로 메서드를 얻고 현재 `thisVal`로 호출한다. |
| `SUPER_CALL` | `dst, argCount, argStartSlot` | `super(...)`. `frame.ctorClass.parent`에서 가장 가까운 생성자를 찾아 현재 인스턴스를 `this`로 실행하고 결과 객체를 `dst`에 쓴다. 두 번째 호출은 `ReferenceError`. |
| `SET_THIS` | `src` | `frame.thisVal`을 `slots[src]`로 교체한다. 생성자 프레임이면 암묵적 반환 대상도 함께 바꾼다. |
| `SET_HOME` | `closure, home` | 메서드 클로저의 `super` 기준이 되는 home 객체를 설정한다. |
| `REST_ARGS` | `dst, start` | 현재 프레임의 실제 인자 배열을 `start`부터 잘라 배열로 만든다. rest 매개변수 바인딩용. |
| `ARRAY_REST` | `dst, src, start` | 배열 패턴 rest. `src`를 `start`부터 `length`까지 **숫자 인덱스**로 모은다(이터레이터 아님). |
| `OBJECT_REST` | `dst, src, exclusions` | 객체 패턴 rest. `src`의 own enumerable 문자열·심볼 키를 복사하되 `exclusions` 배열의 키는 뺀다. `null`/`undefined`는 `TypeError`. |

### 3.5 블록 종료자 (`IrTerminator`)
| Terminator | 피연산자 | 의미 |
| :--- | :--- | :--- |
| `JMP` | `targetBlock` | 동일 노드 내 무조건 분기. |
| `JMP_IF_FALSE` | `condSlot, thenBlock, elseBlock` | `slots[condSlot]` falsy 여부로 조건 분기. |
| `MESH_JUMP` | `targetNodeId, targetBlock` | **이종 메쉬 노드 간 제어 전환** (트램펄린 복귀). IR 단계는 `(targetNodeId, targetBlock)`이고, 비혼돈/fallback 백엔드 emit 단계에서 **`[nodeIndex, pc]` 2워드**로 확정한다(`P2-1`, `M2.0` 구현). *(역사 주: 초기 초안의 `opaqueTicket` 구상은 `M2.3`에서 별도 명령 `Op.CHAOS_JUMP(edgeId, salt16)`으로 확정되었다 — §4.12.)* 예약 `stateHint`는 제거했다. |
| `RET` | `valSlot` | 현재 함수 정상 반환 (`finally` 대기 중이면 `abruptKind = RETURN` 설정 후 `finally` 선행 실행). |
| `THROW` | `errSlot` | 예외 발생 (`ExceptionEntry` 탐색 → `catch`/`finally` 또는 상위 프레임 전파). |
| `AWAIT` | `dstSlot, promiseSlot, resumeBlock` | `isAsync === true` 전용. `Promise.resolve(slots[promiseSlot])`에 `resume`/`throwResume` 연결 후 현재 `CallFrame` 정지. `for await`는 각 step과 sync 폴백 값을 이 terminator로 기다린다. 최상위 `await`가 있으면 엔트리 함수를 async로 빌드한다. |
| `END_FINALLY` | `nextBlock` | `finally` 종료. 프레임의 **완료 스택**에서 레코드 `{ kind, value, targetBlock, resumeEntry }`를 pop한다. `NONE`이면 `nextBlock`으로 진행하고, `THROW`/`RETURN`이면 수행하며, `resumeEntry`가 다른 `finally`를 가리키면 같은 레코드를 그쪽으로 넘긴다. `finally` 안에서 발생한 새 중단은 새 레코드로 push되어 기존 것을 덮는다(`try{throw 1}finally{return 2}` → `2`). 근거는 [VM_REFERENCE.md](./VM_REFERENCE.md) §5. |

---

## 4. 스코프·클로저·`for (let)` 반복 바인딩 규약

1. **TDZ (Temporal Dead Zone)**:
   - 블록 진입 시 모든 `let`/`const` 슬롯은 `LOAD_UNINIT`으로 초기화되며, 선언 이전 접근 지점에는 `CHECK_TDZ`를 삽입한다(정적 분석으로 선언 이후 접근이 확실한 경우 생략 최적화).
2. **`for (let i = 0; i < n; i++)` 반복 바인딩**:
   - 루프 변수 `i`가 루프 내부 클로저에 캡처되는 경우, AST Desugaring / IR Lowering 단계에서 ECMAScript `CreatePerIterationEnvironment`(14.7.4.3)를 그대로 구현한다(**반복당 1셀, Pre-Update 복사**):
     1. 초기화 시 `c = CELL_NEW(initVal)`을 생성한다. (`init` 식 자체에 클로저가 존재하는 경우에만 첫 `test` 진입 전 1회 추가 복사 `c = CELL_NEW(CELL_GET(c))` 수행.)
     2. `test`와 본문(`body`)은 현재 셀 `c`를 공유한다(본문 클로저는 이 `c`를 캡처).
     3. **본문 종료 후(`continue`의 점프 타겟) 증감식(`update`) 직전**에 새 셀 `c = CELL_NEW(CELL_GET(c))`를 할당하고, 증감식(`i++`)은 이 **새 셀 `c`**에서 수행한 뒤 다음 `test`로 점프한다.
   - **금지**: 본문 클로저가 캡처한 셀을 증감식이 직접 갱신하면 클로저가 증가 이후 값을 관측해(`[0, 1, 2]` 대신 `[1, 2, 3]`) 회귀가 발생한다. 또한 루프 내부 `continue`는 반드시 증감식 직전의 `CELL_NEW` 지점으로 점프해야 한다.
   - 클로저에 캡처되지 않는 일반 `for (let i)`는 셀을 만들지 않고 일반 레지스터 슬롯을 사용해 **핫 루프 성능 손실 0**을 유지한다.
3. **반복 바인딩 검증 규약**:
   - 캡처 회귀는 단순 반환값 비교로 잡히지 않으므로, 시맨틱 스위트에 "루프 내부 클로저가 캡처한 값 배열" 비교 테스트를 필수로 포함한다.
   - 기준 케이스:
     - 기본 캡처: `const a = []; for (let i = 0; i < 3; i++) a.push(() => i); a.map(f => f())` → `[0, 1, 2]`
     - 본문 변이 + `continue`: `const a = []; for (let i = 0; i < 4; i++) { a.push(() => i); if (i === 1) { i = 2; continue; } } a.map(f => f())` → `[0, 2, 3]`
4. **네이티브 ↔ VM 클로저 경계 단계적 지원 (`P2-9`, `M2.5` 확정)**:
   - **Phase 1**: VM 내부 중첩 클로저(읽기/쓰기) + 외부 네이티브 변수의 **읽기 전용 캡처**(또는 `mode: 'full'` 전체 파일 가상화).
   - **Phase 2 (`M2.5`, 상세: §4.14)**: 선택적 가상화(`"use vmify"`)에서 외부 네이티브 `let`/`var`를 읽고 쓸 때 바깥 코드를 AST 리라이트하는 대신 스텁이 **`Object.defineProperties(Object.create(null), { x: { get: () => x, set: (__v) => { x = __v; }, enumerable: true, configurable: false } })`** 라이브 브릿지를 `env`로 전달한다([ADR-0005](./adr/0005-role-archetypes-and-chaos-canopy.md) §5):
     - **`ScopeGraph` 확정 바인딩 전용**: `env`는 스코프 분석(`ir/scope.ts`)이 **외부 렉시컬 바인딩으로 확정한 이름에만** 사용한다. 미해결 식별자는 `env`를 거치지 않고 기존 전역/샌드박스 경로(`LOAD_GLOBAL`/`TYPEOF_GLOBAL`/`STORE_GLOBAL`)로 보내 `ReferenceError` 및 `typeof undeclared === "undefined"` 시맨틱을 보존한다.
     - **불변 바인딩 쓰기 보호 (`A6`)**: `const`, `import`, strict `arguments`, `function-name` 스코프의 명명 함수식 이름, `class` 스코프의 클래스 본문 내부 이름은 **`assignable: false`**(getter 전용, `configurable: false, enumerable: true`)로 전달해 쓰기 시 `TypeError("Assignment to constant variable.")`를 유지한다. 외부 `class Foo {}` 선언 자체(`scope.kind !== 'class'`)는 `let`-like로 `assignable: true`다.
     - **불투명 값 전달 (`arguments` / `this`, `A1`)**: ESM은 항상 strict이므로 외부 함수의 `arguments`(화살표 타깃이 캡처하는 경우)는 비앨리어싱 객체이며 `arguments.callee`는 네이티브도 `TypeError`다. 거부하지 않고 **읽기 전용 불투명 값**(`assignable: false`)으로 전달한다. 외부 `arguments`를 캡처하는 화살표 타깃은 `function __vmify_factory()` 대신 `const __vmify_factory = () => (${stripped});` 형태로 lowering해 `fn1`/`fn2` 인덱스를 보존한다(외부 `this`는 `isArrow` creation-time `thisVal` 경유로 동일).
     - **`delete` / `in` / `for-in` 경계 (`A2`)**: `configurable: false, enumerable: true`로 정의해 접근자 삭제 시 strict `TypeError`를 보장하며, `env` 객체 자체는 사용자 코드에 노출되지 않는다.
     - **명시적 미지원 및 거부**: 타깃 범위를 감싸는 `with` 문·타깃 서브트리의 직접 `eval(...)` 호출은 명시적 미지원으로 규정하고 `selector.ts`에서 거부한다(모듈 다른 위치의 `with`/`eval`은 거부하지 않는다).

### 4.5 스코프 분석 산출물 (`ir/scope.ts`)

`oxc-parser`가 스코프/심볼 메타데이터를 제공하지 않으므로(`N-12`), lowering 직전에 자체 패스를 돌린다. 출력은 `ScopeGraph`이며 lowering은 이 그래프만 보고 슬롯/셀 승격과 컨텍스트 opcode를 결정한다.

- `scopes`: `global`/`function`/`function-name`/`block`/`catch`/`class`와 부모·소유 함수·`strict` 전파. `switch` 케이스 본문은 자체 블록 스코프를 갖고, 명명 함수 표현식의 이름은 함수 스코프 밖 `function-name` 스코프에 놓인다.
- `bindings`: `var`/`let`/`const`/`function`/`class`/`param`/`catch`/`import`/`arguments`. `tdz` 플래그, `for (let)` 반복 바인딩의 `perIteration` 플래그, 참조 목록.
- `references`: 이름, 등장 스코프, **해석된 바인딩 id**(미해석이면 `null` = 전역), 읽기/쓰기.
- `functions`: `strict`, `isArrow`, `isAsync`, `isGenerator`, `usesThis`, `usesArguments`, `usesNewTarget`, `usesSuper`, `paramCount`(`fn.length`), `totalParams`, `isMappedArguments`.

**결정적 경계**:
- `perIteration`은 `for` 헤드 `let` 바인딩을 **중첩 함수가 참조할 때만** 참이다. 셀 생성은 이 플래그로만 결정한다.
- `usesArguments`는 암시적 `arguments` 바인딩이 참조될 때 계산된다. 화살표 함수는 자체 `arguments`를 만들지 않으므로 상위 함수로 귀속된다.
- `isMappedArguments`는 `strict`가 아니고 화살표가 아니며 파라미터가 모두 단순 식별자일 때만 참이다.
- **TDZ는 플래그만 기록한다.** `LOAD_UNINIT`/`CHECK_TDZ` 삽입 위치는 문장 순서가 필요하므로 lowering이 결정한다.
- `super`, `with`, `import.meta`는 모델링하지 않고 `diagnostics`에 남긴다.

**검증**: `eslint-scope`(ESLint의 ESTree 스코프 참조 구현)를 차등 오라클로 쓴다. 이름별 바인딩·참조·미해석 개수를 비교하며, 선언 식별자를 참조에서 제외하고 `range`를 주입해야 한다. `eslint-scope`가 모델링하지 않는 `fn.length`는 네이티브 `Function.length`로, `for (let)` 반복 신선도·mapped arguments·화살표 `this`는 네이티브 실행 관찰로 검증한다.

### 4.6 `switch`·레이블 점프

- `switch`는 discriminant를 **한 번** 평가한 뒤, 케이스 테스트를 소스 순서대로 `SEQ`(엄격 동등) + `JMP_IF_FALSE`로 연결한다. `default` 위치와 무관하게 모든 테스트를 평가하고, 본문은 소스 순서대로 fallthrough한다.
- 케이스 본문은 switch 노드 시작의 공유 `block` 스코프를 쓴다. discriminant는 그 바깥에서 평가하고, 케이스 테스트는 안쪽에서 평가하므로 뒤 케이스의 `let`은 TDZ다.
- 연속 레이블은 벗겨서 반복문/`switch` 점프 타깃에 붙인다. 그 외 문장은 자체 exit 블록을 갖는 `label` 타깃으로 감싼다.
- 타깃 `kind`가 `loop`/`switch`/`label`을 구분한다. 라벨 없는 `break`는 `loop`·`switch`만, `continue`는 `loop`만 대상으로 하고, 라벨 점프는 이름으로 찾는다.
- 모든 점프 타깃은 진입 시점의 `finally` 깊이를 기록한다. `break`/`continue`는 그 깊이보다 안쪽 finalizer만 실행하므로, 루프 밖 `finally`가 조기에 실행되지 않는다.

### 4.7 노드 경계 분할(Edge-Closed Region) 및 블록 참조 5종 재작성 규칙 (`P2-1`)

Phase 1 백엔드는 함수당 단일 코드 버퍼·단일 `pc` 공간을 전제하지만, Phase 2 메쉬 분할은 함수의 블록을 여러 논리 노드에 배정한다. 블록 참조가 노드 경계를 넘어 시맨틱을 깨뜨리지 않도록 다음 규칙을 강제한다:

1. **파티셔닝 단위 = Edge-Closed Region**:
   - 단일 블록이 아니라 **edge-closed region** 단위로 노드에 배정한다.
   - region은 **단일 진입 블록**을 가지며, 모든 외부 이탈(exit)은 명시적 terminator(분기·반환·예외)로 끝나야 한다.
   - `try`/`catch`/`finally` 구간과 `await` 재개 지점은 **원칙적으로 동일 region(동일 노드) 내부에 닫는다.**
   - region을 닫을 수 없는 경우의 fallback을 명시한다: **(1) 핸들러 블록 복제** 또는 **(2) 해당 함수 전체를 단일 노드에 강제 배정**.
2. **블록 참조 5종 재작성 표**:

| 참조 | 단일 노드 형태 | 노드 경계를 넘을 때의 재작성 규칙 |
| :--- | :--- | :--- |
| **`JMP` / `JMP_IF_FALSE` 타깃** | 로컬 `blockId` → `pc` | 타 노드 블록이면 `MESH_JUMP(targetNodeId, targetBlock)`로 승격하고, 비혼돈/fallback emit에서는 `[nodeIndex, pc]`로, `M2.3` 혼돈 활성 시에는 `CHAOS_JUMP(edgeId, salt16)`으로 확정한다(§4.12). 조건 분기의 한쪽만 타 노드면 로컬 브릿지 블록에 교차 점프를 배치한다. |
| **`ExceptionEntry`** | `tryStart/End/Catch/Finally` block 범위 | 노드별 부분 테이블로 분할한다. edge-closed region 원칙으로 `try`/`catch`/`finally`를 동일 노드에 닫고, 불가 시 핸들러 복제 또는 단일 노드 fallback. 타 노드 핸들러 진입을 허용하는 경우 핸들러 엔트리를 `(nodeId, pc)` 전환 액션으로 기록한다. |
| **`finally` 완료 스택** | `targetBlock` / `resumeEntry` | Phase 1은 lowering 시점 블록 복제로 `finally`를 전개하며 region 내부에 닫는다. 런타임 완료 스택을 사용하는 경우 레코드의 목적지를 `(nodeId, pc)` 쌍으로 확장한다. |
| **`AWAIT`** | `resumeBlock` | 재개 목적지를 `(nodeId, pc)`로 확장하고, `await` 정지 중 해당 노드의 `pins`를 유지한다([RUNTIME_CONTRACT.md](./RUNTIME_CONTRACT.md) §2.4). |
| **`CALL` 반환** | `caller.slots[frame.retDst]` + `caller.pc` | `slots`는 프레임마다 독립이라 안전하다. 단, callee가 타 노드에서 실행·호핑한 뒤 복귀하므로 **`CallFrame`이 `caller.nodeId`와 `caller.pc`를 함께 보존·복원**하고 복귀 노드 pin을 확인한다. |

3. **핫 루프·Region 응집용 Superset 핸들러 규칙 (`P2-10`)**:
   - §4.8의 아키타입 매핑은 **기본 배정 힌트**다. 예를 들어 `for (...) { s = (s + obj.x) | 0 }`처럼 핫 루프 내부에 `compute`(`ADD_I32`)와 `data`(`GET_PROP`)가 섞인 경우, 정적 1:1 매핑을 강제하면 루프 내부에 `MESH_JUMP`가 생겨 [ADR-0005](./adr/0005-role-archetypes-and-chaos-canopy.md) §2-4("핫 루프 내 `MESH_JUMP` 금지")와 정면 충돌한다.
   - 따라서 **각 노드 엔진은 배정된 블록이 실제 사용하는 opcode 핸들러를 반드시 포함한다(superset은 허용이 아니라 의무다).** 핫 루프·edge-closed region 응집뿐 아니라, 동기 코드가 `async` 소속 opcode를 쓰는 경우처럼 §4.8의 기본 배정이 어긋나는 경우도 이 규칙이 흡수한다.
   - **트리셰이킹 단위는 아키타입이 아니라 `(아키타입, 실제 사용 opcode)` 쌍**이며, §4.8은 엔진 내용의 **상한이 아니다**.
4. **`G-2` 선행 게이트 (`M2.0`)**: 다중 `π_k`·아키타입·혼돈 수풀 도입 전에 **2노드 메쉬 + 단일 `π` + 교차 `JMP`/예외/`finally`/`await` 차등 코퍼스**로 위 5종 재작성 규칙을 먼저 검증한다.

### 4.8 아키타입별 Opcode·Terminator 완전 분할표 (`P2-10`)

`packages/core/src/isa/spec.ts`의 `OPS` **89개(`id 0..88`, `M2.0`에서 `MESH_JUMP`, `M2.3`에서 `CHAOS_JUMP` 하강)**와 `packages/core/src/ir/types.ts`의 `IrOp`(72개)·`IrTerminator`(7종) 합집합(**총 91개**)을 서로소(disjoint)로 분할한다.

- **축 분리 규칙**: `OPS`와 `IrTerminator`의 교집합 6종(`JMP`, `JMP_IF_FALSE`, `RET`, `THROW`, `AWAIT`, `MESH_JUMP`)은 중복 계상을 막기 위해 **`IrTerminator` 축에만** 표기한다.
  - 비-종료 `OPS` = **83개** (`OPS` 89 − 교집합 6)
  - `IrOp` 전용(아직 `OPS` 미하강) = **1개** (`VOID`)
  - `IrTerminator` = **7종** (교집합 6 + IR 전용 1 [`END_FINALLY`])
  - 서로소 합계 = **83 + 1 + 7 = 91** (누락 0, 중복 0)

| 주 아키타입 | 비-종료 `OPS` (83) | `IrOp` 전용 (1) | `IrTerminator` (7) | 소계 |
| :--- | :--- | :--- | :--- | :---: |
| **`compute`** | `CONST`, `MOV`, `INC`, `DEC`, `POST_INC`, `POST_DEC`, `ADD_I32`, `SUB_I32`, `MUL_I32`, `IMUL32`, `ADD_ANY`, `SUB_ANY`, `MUL_ANY`, `DIV_ANY`, `MOD_ANY`, `POW_ANY`, `BIT_AND`, `BIT_OR`, `BIT_XOR`, `SHL`, `SHR`, `USHR`, `LT`, `LTE`, `GT`, `GTE`, `SEQ`, `EQ`, `NEQ`, `SNEQ`, `NEG`, `POS`, `NOT`, `BIT_NOT`, `TYPEOF`, `LEN`, `LOAD_IDX`, `JLT`, `JGT`, `JSEQ`, `JBITNZ`, `XOR_USHR`, `ROTL`, `ADD_JMP` (44) | `VOID` (1) | `JMP`, `JMP_IF_FALSE` (2) | **47** |
| **`data`** | `OBJ_NEW`, `ARR_NEW`, `GET_PROP`, `SET_PROP`, `DEL_PROP`, `IN`, `ARR_PUSH`, `OBJ_SPREAD`, `ARRAY_REST`, `OBJECT_REST`, `NEW_REGEXP` (11) | *(없음)* (0) | *(없음)* (0) | **11** |
| **`control`** | `CALL_DIRECT`, `CALL`, `CALL_METHOD`, `NEW`, `CALL_ARGS`, `NEW_ARGS`, `SUPER_CALL_ARGS`, `GET_SUPER`, `CALL_SUPER`, `SUPER_CALL`, `MAKE_FUNCTION`, `CELL_NEW`, `CELL_GET`, `CELL_SET`, `MAKE_CLOSURE`, `MAKE_CLASS`, `SET_HOME`, `LOAD_GLOBAL`, `STORE_GLOBAL`, `TYPEOF_GLOBAL`, `LOAD_UNINIT`, `CHECK_TDZ`, `GET_THIS`, `SET_THIS`, `REST_ARGS`, `GET_ARGS`, `REQUIRE_OBJECT`, `CHAOS_JUMP` (28) | *(없음)* (0) | `MESH_JUMP`, `RET`, `THROW`, `END_FINALLY` (4) | **32** |
| **`async`** | *(없음)* (0) | *(없음)* (0) | `AWAIT` (1) | **1** |

- **프리셋별 적용**:
  - `fast`: 아키타입 분할 없이 **단일 통합 레지스터 엔진**이 실제 사용 opcode 전부를 하나의 `switch`에 트리셰이킹해 실행한다(Phase 1 기준선과 정합).
  - `balanced`: `compute` + `data` + `control` + §4.7 superset 규칙 (`isAsync` 존재 시 최소 비동기 브릿지만 트리셰이킹).
  - `hardened`: 4종 (`async` 기본 포함, `isAsync` 부재 시 트리셰이킹) + §4.7 superset 규칙.
- **`M2.2` 착수 조건 (커버리지 테스트)**: `packages/core/test/`에 `OPS`의 모든 키와 `IrTerminator['op']` 전건이 정확히 하나의 아키타입에 배정되었는지 검사하는 테스트를 둔다(누락·중복 시 빌드/테스트 실패). 여기에 더해, **각 노드 엔진이 배정된 블록이 실제 사용하는 opcode 핸들러를 전부 포함하는지**(§4.7 superset 의무)도 함께 검사한다 — 프리셋별로 엔진을 조립한 뒤 사용 opcode 집합과 핸들러 집합의 차집합이 비어 있어야 한다.
- **`G-2.5` 확장 예고 (설계 확정, 미구현)**: §4.15의 스택 서브 ISA 9종(`PUSH`/`PUSHC`/`POP`/`GET_PROP_S`/`SET_PROP_S`/`DEL_PROP_S`/`ARR_PUSH_S`/`OBJ_SPREAD_S`/`IN_S`)이 추가되면 `OPS` **98**, 서로소 합계 **103**, `data` **22**가 된다. `fast`는 이 opcode를 사용하지 않으므로 현재 golden과 바이트가 같다.

### 4.9 `M2.0` 메쉬 배선 구현 계약

`M2.0`은 위 설계를 다음 런타임 형태로 고정했다(`packages/core/src/mesh/`).

- **노드 뷰**: `planMeshFunction`이 자연 루프 집합(`computeLoopDepths`, DFS back edge)을 계산해 hot 블록을 한 노드에 모으고, 진입 블록을 가진 노드를 항상 **node 0**으로 정렬한다. 새 프레임은 `pc = 0`에서 시작하므로 진입 노드가 0이어야 한다.
- **재작성**: `rewriteMeshFunction`은 노드별 블록 id를 0부터 다시 매기고, 교차 `JMP`는 `MESH_JUMP`, 조건/`AWAIT`/`END_FINALLY`의 교차 간선은 **브릿지 블록 + `MESH_JUMP`**로 바꾼다. `ExceptionEntry`는 노드별로 분할하며, 핸들러가 다른 노드에 있으면 `catchNodeId`를 기록한다.
- **백엔드**: `compileMeshModule`(기본 경로 아님)이 노드별 `Assembler`를 만들고, 모든 라벨을 배치한 뒤 교차 노드 대상 `pc`를 패치한다. `superops`의 슬롯 읽기 횟수는 **함수 전체** 기준이다(노드별 집계는 다른 노드의 마지막 사용을 놓쳐 융합이 비건전해진다).
- **런타임**: `VmFunction.nodes[]`가 노드별 `code`/`consts`/`blocks`/`handlers`를 소유하고, `Frame.nodeIndex`가 현재 노드를, `Frame.code`/`Frame.consts`가 **프레임 커서**를 가진다. `RET`·예외 복귀·`MESH_JUMP`·교차 `catch`는 커서를 1회 재바인딩하며, standalone 런타임도 동일한 커서를 쓴다(`RUNTIME_CONTRACT.md §2.5`). M2.0의 `nodeIndex`는 **함수 내 노드 인덱스**이며, 전역 `nodeId`(`NodePool`)는 M2.4에서 매핑한다.
- **검증 범위**: 메쉬 노드 코드는 다른 노드에서 진입한 슬롯 상태를 국소적으로 증명할 수 없으므로 구조 검증(명령 경계·Mesh 대상·슬롯/상수 범위)만 수행하고, definite-assignment 데이터플로 검증은 단일 노드 코드에만 적용한다. 동작 동등성은 차등 코퍼스가 담당한다.
- **기본 경로 불변**: `compileModule`은 단일 노드 그대로이며 `fast` 프리셋이 이 경로를 쓴다. `balanced`/`hardened`는 `compileMeshModule`로 진입한다. 단일 노드 직렬화 출력에는 `nodes`가 추가되지 않는다.

### 4.11 `M2.2` 아키타입·`π_k`·경계 브릿지 구현 계약

`M2.2`는 `packages/core/src/mesh/`와 런타임을 다음 형태로 고정했다.

- **분할표**: `mesh/archetypes.ts`가 `OPS` 83(비종료) + `IrOp` 전용 4 + `IrTerminator` 7 = **94개 서로소 분할**(compute 47 / data 13 / control 33 / async 1)을 소유한다. `archetypes.test.ts`가 누락·중복을 빌드 실패로 만든다.
- **Region 우선 배정**: `mesh/regions.ts`가 CFG SCC(자연 루프), `try`/`catch`/`finally` 구간, `AWAIT` 재개점을 union-find로 **원자 region**으로 묶는다. 파티셔너는 region을 쪼개지 않으므로 핫 루프와 `finally`가 노드 경계를 넘지 않는다. region의 아키타입은 opcode 히스토그램(`CONST`/`MOV`/`LOAD_UNINIT`/`CHECK_TDZ` 무가중, `AWAIT` 가중 8, `data` 3, 그 외 2)의 최댓값이며 동률은 `compute`다.
- **프리셋 유도**: `fast`는 단일 통합 엔진(현행 `switch`, 모든 사용 opcode 트리셰이킹) + `0-hop`. `balanced`는 `compute`·`data`·`control`, `hardened`는 4종(`async`는 `AWAIT` 존재 시에만)이다. 기본 `nodeCount`는 `balanced` 3, `hardened` 4이며 옵션 상한은 각각 16, 32다(`fast`는 2).
- **엔진**: `VmNodeCode.engine`(노드) 또는 `VmFunction.engine`(단일 노드 함수)이 아키타입 엔진 id를 가진다. 런타임은 `switch (f.en)`으로 엔진을 고르고 엔진 내부 루프에서 opcode를 디스패치한다. 각 엔진은 그 엔진에 배정된 **모든 노드의 사용 opcode 합집합**을 포함한다(§4.7 superset 의무). 프레임/노드가 바뀌는 op만 엔진 루프를 빠져나가므로 핫 루프에는 엔진 선택 비용이 없다.
- **`π_k`**: `mesh/permute.ts`가 노드별 `π[logical] = physical`을 만든다. 연속 슬롯 윈도(`CALL*` 인자, `ARR_NEW`, `MAKE_CLOSURE`)는 identity로 고정하고 나머지만 셔플한다. 어셈블리 후 슬롯 피연산자와 `handler.catchSlot`(catch 노드의 π)만 치환한다. `MESH_JUMP`·교차 `catch`에서 `next[π_B[i]] = slots[π_A[i]]`로 1회 리맵하며, 이 지점은 M2.3 혼돈 트램펄린이 대체할 단일 경계다. 프레임 인자·캡처 셀은 진입 노드의 π로 설치한다.
- **`INV-C1`**: `runtime/integrity.ts`가 노드별 `H(engine, code, π, prev)` 체인을 계산해 `VmNodeCode.digest`에 넣는다. 런타임은 함수 첫 활성화 시 1회 검증하고 불일치 시 `RangeError`를 던진다. 이는 무결성 지문이며 기밀성이 아니다. `π`/digest는 분할된 함수에만 붙고 `fast`·단일 노드 함수는 0바이트를 추가한다.
- **직렬화**: literal은 노드에 `e`/`y`/`d`, 단일 노드 함수에 `e`를 추가한다. packed 포맷은 §4.10의 version 2를 따른다. 선택 모드에서 함수 id 재배치 후에는 digest 체인을 재계산한다.

### 4.10 동기 패커 와이어 포맷 (`M2.1a`, v4 기준)

`pack/serialize.ts`가 `VmProgram`을 다음 바이트 스트림으로 직렬화하고, `runtime/emit/unpack.ts`가 같은 포맷을 standalone 런타임에서 재구성한다. `unpackProgram`은 테스트용 참조 디코더다. 필드 순서·플래그 비트·sentinel의 단일 기준은 이 절이며, 수치 상수는 `pack/wire.ts`를 공유한다.

- **헤더**: `u8 version = 4`, `varint functionCount`.
- **함수**: `varint slotCount`, `paramCount`, `capturedSlots.length` + 각 슬롯, `u8 flags` + 선택적 `varint engine`.
  - `flags`: bit0 `isAsync`, bit1 `isArrow`, bit2 `nodes`, bit3 `engine`, bit4 `chaos`.
  - 단일 노드(`nodes = 0`): `code`, `consts`, `blocks`, `handlers`. 이어서 `chaos = 1`이면 `chaos[]`.
  - 메쉬(`nodes = 1`): `varint nodeCount` + 노드별 필드. 이어서 `chaos = 1`이면 `chaos[]`. 최상위 `code`/`consts`/`blocks`/`handlers`는 노드 0의 별칭이며 와이어에 중복 기록하지 않는다.
- **노드**: `code`, `consts`, `blocks`, `handlers`, `u8 nodeFlags` + 선택적 `varint engine` / `varint π.length` + π 항목 / `varint digest`.
  - `nodeFlags`: bit0 `engine`, bit1 `permutation`, bit2 `digest`, bit3 `sealed`.
- **`code`**: `varint wordCount` + 워드별 `varint`.
- **`blocks`**: `varint count` + `(varint id, varint offset)`.
- **`handlers`**: `varint count` + `(tryStart, tryEnd, catchOffset, catchSlot+1, catchNode+1)`. `catchSlot+1 == 0`은 `null`, `catchNode+1 == 0`은 필드 없음.
- **`consts`**: `u8 tag` + 값. tag `0..7`은 `undefined`/`null`/`false`/`true`/`number`/`string`/`bigint`/`regexp` 순서다. 숫자는 IEEE754 little-endian 8바이트로 `NaN`/`Infinity`/`-0`을 보존하고, 문자열은 UTF-16 코드 단위 `varint` 배열로 lone surrogate까지 보존한다.
- **`chaos`**: `varint edgeCount` + 엣지별 `varint hopCount` + 홉별 `u8 engine`, `varint ticket`, `varint progLen`, `u8[progLen]`.
- **선택 필드 이력**: `engine`/`π`/`digest`는 `M2.2`, `chaos[]`는 `M2.3`, `nodeFlags` bit3 `sealed`는 `M2.4`에서 추가됐다. 모두 v4의 선택 필드이며, 없으면 이전 의미로 해석한다.
- **리더 형태 차이**: `deserializeProgram`은 `isAsync: false`/`isArrow: false`/`blocks: []`/`handlers: []`를 항상 채우고, standalone `_u`는 해당 optional 필드를 생략한다. 동작 계약은 동일하며 기준은 어디까지나 와이어 바이트다.
- **리더 방어 범위 (E — 후속 결정)**: 현재 packed 페이로드는 **빌드 시 생성되어 번들에 포함되는 신뢰된 산출물**로 가정한다. 따라서 번들 자체를 변조할 수 있는 공격자는 디코더를 우회할 수 있으므로 이 항목은 현 위협 모델의 범위 밖이다. 다만 두 리더의 방어 수준은 다르다.
  - `deserializeProgram`: 잘린 varint/코드/블록/핸들러/상수/카오스 테이블과 trailing byte를 `RangeError`로 거부하고, `base64Decode`는 잘못된 문자를 거부한다.
  - standalone `_u`: `remaining` 개념이 없어 범위를 벗어난 `src[p++]`를 `undefined`(비트 연산 시 0)로 진행하고, trailing byte를 무시하며, Base64의 잘못된 문자를 63으로 매핑한다. 길이 필드가 큰 절단 입력에서는 늦게 `Bad op`/`RangeError`로 실패하거나 메타데이터가 어긋난 채 실행될 수 있다.
  - `INV-C1`(`_vf`)은 메쉬 노드의 `code`/`permutation` 변조를 첫 활성화 시 잡지만, `slotCount`·핸들러·상수 같은 함수 메타데이터는 해시에 포함하지 않으며 `fast`는 digest 자체가 없다.
  - **보류 결정**: emitted 리더에 최소 bounds/trailing 검사를 추가할지, `INV-C1` 범위를 메타데이터까지 넓힐지는 `fast`/`balanced` 크기 게이트와의 트레이드오프를 보고 별도로 결정한다. 그때까지 신뢰할 수 없는 출처의 packed 페이로드 주입은 지원하지 않는다.
- **Pre-1.0 단일 버전 정책 (`M2.4` 확정)**: 프로덕션 1.0 이전에는 패커 와이어 포맷의 구버전 하위 호환을 유지하지 않는다. `M2.4`부터 라이터·리더 모두 **단일 현행 버전(`version = 4`)**만 쓰며(`version !== 4` → `RangeError`), 구버전(v2/v3) 분기는 제거한다. 단, standalone 디코더 `_u`의 선택 필드 헬퍼(`rq`, `l:1` 등)는 `fast` 크기 보존을 위해 기능 플래그별로 계속 트리셰이킹한다.

파이프라인은 `serialize → [> 1024B ? LZSS] → XOR(xorshift32, key=`deriveSubSeed(seed, 'pack')`, 0은 비영 초기값으로 보정) → Base64`다. LZSS는 8토큰 플래그 바이트, 12비트 거리(≤4095), 4비트 길이(3..18)를 쓰며, 압축 결과가 원본보다 작을 때만 채택한다. 디코더는 동기·CSP-safe이고 `_P = _u(payload, key)`로 함수 테이블을 만들며, LZSS 디코딩 루프는 실제로 압축된 페이로드에만 조건부 출력한다. `packed` 옵션이 없으면 기존 literal 출력 경로를 그대로 쓴다.

### 4.12 `M2.3` Chaos Canopy v1 구현 계약 (`P2-3`, Round 4 `P2-12`~`P2-27` / `D6`~`D11` 확정)

> **상태**: 구현 완료(`M2.3`, 2026-12-03). `packages/core/src/isa/spec.ts`는 `id 0..88`(`OPS` 89개, §4.8 서로소 합계 94)이며, `Op.CHAOS_JUMP`(id 88)가 `control` 아키타입으로 배선됐다.
> - **구현 검증 (`P2-20`/`P2-21`)**: `chaos-engine.test.ts`(전단사·역함수·경계), `chaos-compile.test.ts`(합성·fallback·DCE/이식·핫루프), `chaos-wire.test.ts`(v4), `emitter-parity.test.ts`(고정 벡터·packed), `size-gate.test.ts`(`fast` golden·worst-case)가 담당한다.

1. **활성 조건 (`D6`, `P2-12`) 및 비인지 경계 명령 (`Op.CHAOS_JUMP`)**:
   - **프리셋 유도 내부 플래그 (`D6`)**: `chaos`와 아키타입 파이프라인은 `ObfuscateOptions`의 public 옵션이 아니라 프리셋(`fast`: 0-hop / `balanced`: 1-hop / `hardened`: 1~3-hop)에서 유도되는 내부 합성 플래그다(`assertSupportedOptions` 미구현 옵션 계약과 무충돌). 테스트에서 특정 엔진(`0`/`1`/`2`)·홉 수를 강제할 수 있는 훅은 내부 `MeshCompileOptions`에만 둔다.
   - **명령 정의**: `Op.CHAOS_JUMP` — `id: 88`, `operands: ['I', 'I']` (`[edgeId, salt16]`), `flow: 'jump'`, 주 아키타입: **`control`**. `Op.MESH_JUMP`(id 87, `[targetNode, targetPc]`)는 `M2.0`/`M2.2` 호환 및 비혼돈/fallback 경로로 유지한다.
   - **전문화 VM 비인지**: 혼돈 활성 함수에서 교차 노드 전환은 오직 `CHAOS_JUMP(edgeId, salt16)`만 방출한다. 전문화 VM 노드 바이트코드는 목적지 `(targetNode, targetPc)`, 상대 `π_B`, 혼돈 엔진 종류를 포함하지 않는다.
   - **`edgeId` 할당 및 결정적 정렬 (`P2-18`)**: `edgeId`는 **교차 점프 사이트당 1개**(`0..E-1`)를 부여하며, `(sourceNodeIndex ASC, blockId ASC)` 순으로 결정적 정렬한다. 시드가 달라져도 동일 CFG 간선에 동일 `edgeId`가 배정되어 2시드 비교 가능성을 보존한다.

2. **데이터 모델, 단일 소스, 통합 시그니처 (`D7`, `D9`, `P2-13`, `P2-15`, `P2-27`)**:
   ```ts
   export type ChaosEngineId = 0 | 1 | 2; // 0: BraidQuandle, 1: MapQueue, 2: GenPingPong

   export interface VmChaosHop {
     readonly engine: ChaosEngineId;
     readonly ticket: number;      // uint32
     readonly prog: Uint8Array;    // 엔진별 초소형 바이트코드
   }

   export interface VmChaosEdge {
     readonly hops: readonly VmChaosHop[];
   }
   // VmFunction.chaos?: readonly VmChaosEdge[];
   ```
   - **단일 TS 소스 (`D7`, `P2-13`)**: `packages/core/src/runtime/chaos/`에 엔진별 단일 실행·역합성 모듈을 두고 **컴파일러 합성기와 `runVm`이 같은 함수를 호출**한다. standalone emitter는 동일 알고리즘을 방출하되, 고정 `(engine, slots, ticket, salt, prog)` 벡터에 대해 슬롯 배열과 `out32`를 비교하는 패리티 픽스처를 `emitter-parity.test.ts`에 고정한다(Engine `2`의 1-hop·2-hop·3-hop 포함).
   - **서브시드 (`P2-6`)**: 엣지별 시드는 `deriveSubSeed(seed, 'chaos:' + fnId + ':' + edgeId)`로 유도해 `pi:`·`pack` 스트림과 완전 분리한다.
   - **통합 홉 시그니처 & `salt16` forward 입력 (`D9`, `P2-15`, `P2-27`)**:
     - 모든 엔진은 공통 시그니처 `runChaosHop(engine, slots, ticket, salt, prog) → { slots: SlotFile, out32: number }`을 구현한다.
     - 홉 `0`의 `salt`는 `CHAOS_JUMP`의 16비트 피연산자를 **`salt16 >>> 0`으로 zero-extend**해 32비트 인자로 넘긴다. 다중 홉(`hardened`)에서는 중간 홉 `h`의 32비트 반환값 `out32`를 다음 홉 `h+1`의 `salt` 인자로 연쇄 전달한다(중간 홉 생략·변조 시 최종 목적지가 파손됨).
     - 초기 32비트 상태 시드: `s0 = (ticket ^ Math.imul((salt ^ 0xa5a5) | 1, 0x9e3779b1)) >>> 0` (라우트 시드를 `salt` 의존적으로 교란).
     - 최종 홉 출력 `out32`는 3-엔진 공통 32비트 라우트 포맷 `((targetNode << 16) | targetPc) >>> 0`이며, 트램펄린은 추출 직후 **`node = (out32 >>> 16) % nodes.length`, `pc = (out32 & 0xffff) % nodes[node].code.length`**로 범위 마스킹한다(비예외 계약 유지 + 타 엣지 `salt` 이식 시 크래시 없이 오동작). `% 0`(`NaN`) 방지를 위해 구조 검증 및 emit-time assertion으로 **`nodes.length > 0` 및 모든 노드의 `code.length > 0`**을 선행 보장한다.
   - **`SlotFile` 종류 보존 (`P2-17`, `P2-27`)**: 모든 혼돈 엔진은 입력 `slots`와 동일한 종류(`Array` / `Int32Array` / `Float64Array`)의 `SlotFile`을 반환해, **입력 `SlotFile` 종류가 허용하는 값과 시맨틱**(`Array`의 임의 JS 값 `NaN`/`-0`/`BigInt`/객체/심볼, `Int32Array`의 32비트 정수 절단, `Float64Array`의 부동소수점)을 100% 보존한다.

3. **물리 엔진 3종, 수학적 계약, 홉 선택 및 비순환 Fallback 체인 (`D8`, `P2-14`, `P2-18`, `P2-22`, `P2-24`, `P2-25`)** (모두 100% 동기 `INV-T1`, 교차 1회용 무상태 `P2-3`, CSP-Safe, 비예외 순수 연산; 미사용 엔진은 트리셰이킹):
   - **Engine `0` — `BraidQuandle-VM` (`balanced` 기본 + `hardened`, 지원 범위 `N ≤ 128`, ~280 B min)**:
     - **전이표**: `s0`를 4바이트 레인 `c = [(s0 >>> 24) & 255, (s0 >>> 16) & 255, (s0 >>> 8) & 255, s0 & 255] ∈ (Z/256)^4`로 분해한다. `prog`의 각 바이트 `b`에 대해 `o = (b << 24) >> 24`(부호 있는 `Int8`), `g = o >= 0 ? o : ~o`, `a = g & 3`, `d = (g + 1) & 3`(`a ≠ d` 항등 보장):
       1. 슬롯 스왑: `g + 1 < slots.length`일 때만 `slots[g] ↔ slots[g + 1]` 교환(컴파일러는 항상 `0 ≤ g < slots.length - 1`만 방출).
       2. 콴들 레인 갱신 (`slots.length`와 무관하게 매 바이트 무조건 실행):
          - `o >= 0` (`σ_g`): `c[a] = (3 * c[a] - 2 * c[d] + (g | 1)) & 255`
          - `o < 0` (`σ_g⁻¹`): `c[a] = (171 * (c[a] + 2 * c[d] - (g | 1))) & 255`
       3. 최종 출력: `out32 = ((c[0] << 24) | (c[1] << 16) | (c[2] << 8) | c[3]) >>> 0`.
     - **역함수 및 전단사(Bijectivity) 증명 (`D8`)**: 각 스텝 `S_b : (Z/256)^4 → (Z/256)^4`는 `a ≠ d`이므로 `c[d]`를 고정한 상태에서 `c[a]`에 대한 아핀 전단사이며, `gcd(3, 256) = 1`, `3 × 171 = 513 ≡ 1 (mod 256)`이므로 야코비안 행렬식이 `3` 또는 `171 ∈ (Z/256)^×`다. 따라서 임의 길이 `prog`의 합성 함수는 `(Z/256)^4` 위의 **전단사(단사+전사)**다. 역방향 실행(`prog`를 역순 순회하며 `o >= 0`에 `171` 식, `o < 0`에 `3` 식 적용)은 임의의 목표 `out32`에 대해 **항상 유일한 초기 상태 `s0`**를 산출하며, `ticket = (s0 ^ Math.imul((salt ^ 0xa5a5) | 1, 0x9e3779b1)) >>> 0`로 복원한다.
     - **자동 DCE 저항 변환**: 컴파일러는 `π_A → π_B` 인접 전치 분해에 시드 기반 순수 브레이드 `σ_g²`(`slots[]`엔 항등이나 `3² = 9 ≢ 1 mod 256`이므로 `c[]`를 비자명하게 변형; `σ_g σ_g⁻¹`은 주입 금지)와 Reidemeister III(`σ_i σ_{i+1} σ_i ↔ σ_{i+1} σ_i σ_{i+1}`) 재작성을 주입한다.
   - **Engine `1` — `MapQueue-VM` (`balanced` + `hardened`, 지원 범위 `N ≤ 361`, ~220 B min)**:
     - **내장 캡처 (`P2-18`)**: standalone 런타임 IIFE 시작 시점과 `runVm`의 `packages/core/src/runtime/chaos/` 모듈 로드 시점에 `Map`, `Map.prototype.forEach`, `Map.prototype.delete`, `Map.prototype.set`을 클로저에 1회 캡처해 `.call`로 호출한다(페이지 스크립트의 `Map.prototype` 몽키패칭 면역).
     - **단일 종료 상한 (`P2-18`, `P2-24`)**: `prog`는 `u16 bitCount`(앞 2바이트, little-endian) + packed 비트스트림으로 구성한다. 비트 `0`은 꼬리 재삽입(`delete` + `set`), 비트 `1`은 방출(`out[w++] = v; delete`)이다. `N`개 슬롯의 임의 퍼뮤테이션은 emit `N`회 + requeue 최대 `N(N-1)/2`회이므로 **`bitCount ≤ N(N+1)/2 ≤ 65535` (`N ≤ 361`)**을 계약 상한으로 고정하며, 런타임은 스텝당 `fuel`(초기값 `bitCount`)을 1씩 감소시켜 유한 종료를 보장한다.
     - **비순환 라우트 산출 및 역산 (`P2-22`)**: 해시 `h`는 `0x811c9dc5`에서 시작해 **`(k, step)`만으로** FNV-1a를 접는다(`s0` 비의존). 여기서 `k`는 방출 순번(`w`), `step`은 현재 원소의 누적 requeue 횟수(`r`)이며 `mix = ((w << 16) | r) >>> 0`이다. 루프 종료 후 `out32 = (h ^ s0) >>> 0`을 반환한다. `h`가 `s0`와 무관하므로 컴파일러는 `runtime/chaos/` 동일 함수로 `h`를 구한 뒤 **`s0 = (h ^ targetOut32) >>> 0`**, **`ticket = (s0 ^ Math.imul((salt ^ 0xa5a5) | 1, 0x9e3779b1)) >>> 0`**으로 정확히 역산한다(다중 홉 연쇄 포함 왕복 일치 보장).
   - **Engine `2` — `GenPingPong-VM` (`hardened` 2~3-hop 전용, 지원 범위 `N ≤ 256`, ~260 B min, `P2-25`)**:
     - **`prog` 포맷**: 짝수 길이 `Uint8Array`(`2 * T` 바이트). 각 스텝 `t ∈ [0, T-1]`은 2바이트 스왑 쌍 `(i = prog[2t], j = prog[2t + 1])`을 인코딩한다(`0 ≤ i, j < N ≤ 256`). 임의 퍼뮤테이션 `π_A → π_B`는 최대 `N - 1`개 전치(`O(N)` 바이트)로 분해되며, 컴파일러는 시드 기반 항등 더미 스왑 쌍 `(i, j), (i, j)` 또는 자기 스왑 `(i, i)`를 주입해 `slots[]`는 보존하되 `h`를 변형시킨다.
     - **2-제너레이터 동기 탁구 전이표**:
       - 진입 시 입력 `slots`를 동일 `SlotFile` 종류로 복제한 `buf`와 두 개의 교차 1회용 동기 제너레이터 `gA(buf, prog)`·`gB()`를 생성한다(Promise/마이크로태스크 0건, `INV-T1` 준수; 탈출 시 즉시 폐기).
       - **`gA` (슬롯 스왑 코루틴)**: `t = 0 .. (prog.length >>> 1) - 1` 동안 `i = prog[2t]`, `j = prog[2t + 1]`에 대해 `i < buf.length && j < buf.length`이면 `buf[i] ↔ buf[j]`를 교환하고, `mix = (((i << 8) | j) ^ t) >>> 0`을 `yield`한다.
       - **`gB` (FNV-1a 누산 코루틴)**: 지역 `h = 0x811c9dc5`를 유지하며 트램펄린이 `gB.next(mix)`로 넘긴 `mix`마다 `h = Math.imul((h ^ mix) >>> 0, 0x01000193) >>> 0`을 갱신하고 `yield h`한다(`s0` 비의존).
       - 트램펄린 루프는 `gA.next()`가 `done: true`를 반환할 때까지 `mix → gB.next(mix)`를 왕복하며, 종료 후 **`out32 = (h ^ s0) >>> 0`**을 반환한다.
     - **역산 (`P2-25`)**: `h`가 `(prog)`만의 함수이므로 컴파일러는 `runtime/chaos/` 동일 함수로 `h`를 구한 뒤 `s0 = (h ^ targetOut32) >>> 0`, `ticket = (s0 ^ Math.imul((salt ^ 0xa5a5) | 1, 0x9e3779b1)) >>> 0`으로 유일하게 역산한다.
   - **홉별 엔진 배정표 및 비순환 Fallback 체인 (`P2-24`, `P2-25`)**:
     - **홉 선택 규칙**:
       - `fast`: `0-hop` (비활성).
       - `balanced` (`1-hop`): hop `0` ∈ `{0, 1}` (시드 선택, 기본 가중 `0` 우선).
       - `hardened` (`1~3-hop`): `1-hop` 엣지는 hop `0` ∈ `{0, 1}` (**1-hop에 Engine 2 금지**); `2-hop`은 hop `0` ∈ `{0, 1}`, hop `1` = `2`; `3-hop`은 hop `0` ∈ `{0, 1}`, hop `1` ∈ `{0, 1, 2}`, hop `2` = `2`. (내부 테스트 훅은 임의 엔진/홉 수 강제 가능.)
     - **단방향 비순환 Fallback 체인 (`P2-24`)**: 선택한 엔진이 슬롯 수 상한 또는 환경 조건을 만족하지 못하면 다음 **단방향 순서**로만 하강한다(순환 금지):
       `Engine 2 (N ≤ 256) → Engine 0 (N ≤ 128) → Engine 1 (N ≤ 361, Map 캡처 성공) → 함수 단위 비혼돈(MESH_JUMP + 전체 y)`
       (단, Engine 0이 `N > 128`로 실패하면 Engine 1로만 이동하며, Engine 1이 `N > 361` 또는 `Map` 캡처 불가로 실패하면 Engine 0으로 되돌아가지 않고 즉시 함수 단위 비혼돈으로 종결한다.)
     - **Fallback 재합성 (`P2-24`, `P2-25`)**: 강등된 홉은 동일 `π_A → π_B`와 목표 `out32`를 유지한 채 새 엔진의 `prog`/`ticket`을 재합성한다. 각 홉의 `out32`는 그 홉의 목표값이므로 다음 홉의 `salt`는 바뀌지 않으며, 이후 홉은 재합성하지 않는다.

4. **비진입 노드 `y` 생략, 실패 경로, 혼돈 바이트 예산 (`D10`, `D11`, `P2-16`, `P2-17`, `P2-19`)**:
   - **비진입 노드 `y` 생략의 목적 (`D11`, `P2-19`)**: 혼돈 활성 함수에서는 진입 노드 `nodes[0].y`(프레임 인자 `0..paramCount-1`·`capturedSlots` 설치용)만 유지하고 비진입 노드(`k ≥ 1`)의 `y`(`permutation[]`)를 생략한다. 이는 크기 최적화가 아니라 **평문 `π_k` 테이블을 번들에서 제거하는 난독화 목적**이다(`prog`는 `O(n²)` 바이트일 수 있어 gzip 크기가 늘 수 있음). 1-hop부터 우선 적용·실측한 뒤 예산 내에서 3-hop으로 확대한다.
   - **교차 `catch` Post-Condition (`P2-17`)**: 파티셔닝 직후 `handler.catchNode !== undefined && handler.catchNode !== nodeIndex`인 핸들러가 하나라도 발견되면, 해당 함수를 **함수 단위 비혼돈 경로(`MESH_JUMP` + 전체 `y`)**로 fallback한다("region이 원자적이다"를 가정이 아니라 강제 검사로 유지).
   - **16비트 `pc` Guard & 혼돈 바이트 예산 (`D10`, `P2-16`)**:
     - `nodes.length > 0xffff` 또는 임의 노드의 `code.length > 0xffff`이면 해당 함수를 단일 노드 fallback(혼돈 비활성)으로 되돌린다.
     - 함수 단위 혼돈 바이트 예산(`prog` 총 바이트 상한, 기본 `4096` B)을 두고, 초과 시 결정적으로 **`3-hop → 1-hop → 함수 단위 비혼돈(`MESH_JUMP` + 전체 `y`)`** 순으로 축소한다(함수 단위 all-or-nothing).

5. **와이어 포맷 v4, `INV-C1` 파이프라인 순서, 구조 검증 (`P2-17`, `P2-23`, `P2-26`, `M2.4`)**:
   - **Pre-1.0 단일 와이어 v4 (`P2-26`, `IR.md` §4.10·§4.13)**:
     - **Writer (`pack/serialize.ts`)**: 헤더는 항상 **`u8 version = 4`**이며, `VmFunction` `flags` **bit 4 (`FLAG_CHAOS = 16`)**로 선택적 `chaos[]` 섹션(`varint edgeCount` + 엣지별 `varint hopCount` + 홉별 `u8 engine`, `varint ticket`, `varint progLen`, `u8[progLen]`)을 직렬화한다. `nodeFlags` **bit 3 (`NODE_FLAG_SEALED = 8`)**로 실링 여부를 기록한다.
     - **Reader (`unpackProgram` & standalone `_u`)**: `version !== 4`는 즉시 `RangeError`로 거부한다. `chaos[]`는 bit 4, sealed 플래그는 bit 3로 읽는다. literal 출력은 `fn.chaos` 존재 시에만 `x` 필드를, sealed 노드에만 `l:1`을 방출한다(기존 `h`는 핸들러 테이블이므로 충돌을 피한다).
   - **`INV-C1` 다이제스트 확장 공식 및 파이프라인 순서 (`P2-17`, `P2-23`)**:
     - `computeDigestChain(nodes, chaos?)`에서 `chaos !== undefined && chaos.length > 0`이면 **노드 0 해시 직전의 초기 시드**를 `hash = digestChaos(chaos, DIGEST_SEED)`로 갱신한다(`digestChaos`는 `chaos.length`, 각 엣지의 `hops.length`, 각 홉의 `engine`, `ticket`, `prog.length`, `prog` 바이트를 `digestMix`로 순서대로 혼합). `chaos === undefined`이면 `DIGEST_SEED`에서 그대로 시작해 v2 체인과 **100% 바이트 동일**하며, 별도 `chaosDigest` 필드 없이 `nodes[0].digest`부터 모든 혼돈 엣지 변조를 감지(`RangeError`)한다.
     - **파이프라인 순서 고정 (`P2-23`)**: 컴파일 순서는 반드시 **`노드 어셈블리 → chaos 엣지 생성(및 비진입 y 생략) → computeDigestChain(nodes, fn.chaos)`** 순을 따른다(`backends/register.ts` 초기 계산). 또한 선택 모드의 함수 id 재배치(`prepared.ts` `relocateFunctionIds`)에서도 반드시 **`computeDigestChain(relocated, fn.chaos)`**로 `fn.chaos`를 함께 전달해 재계산한다.
   - **구조 검증 (`isa/validate.ts`, `P2-17`, `P2-27`)**:
     - **함수 단위 상호 배타(all-or-nothing)**: `fn.chaos !== undefined`이면 해당 함수에 `Op.MESH_JUMP`가 **0개**여야 하고, `fn.chaos === undefined`이면 `Op.CHAOS_JUMP`가 **0개**여야 한다.
     - 혼돈 활성 함수는 `nodes.length > 0` 및 모든 `node.code.length > 0`을 보장해야 하며(`% 0` 방지), 모든 `Op.CHAOS_JUMP`는 `edgeId < fn.chaos.length`, `hops.length >= 1`, `engine`이 `ChaosEngineRegistry`에 등록된 id(`M3.2`까지 `0..4`)를 만족해야 한다.

6. **`M2.3` 5축 검증 게이트 (`P2-20`, `P2-22`~`P2-27`)**:
   1. **자동 DCE/슬라이싱 저항 & 이식 방어 검증 (`P2-20`, `P2-27`)**:
      - 테스트 전용 리맵 우회 훅(또는 수동 변조 방출 코드)으로 혼돈 슬롯 리맵을 건너뛰면 실제 코퍼스 출력이 깨짐을 단정.
      - `BraidQuandle`에서 순수 브레이드 `σ_g²` 쌍 하나만 제거해도 `(targetNode, targetPc)` 라우팅이 즉시 깨짐을 단정.
      - 동일 `prog`/`ticket`에 다른 `salt16`을 넣어 실행할 때 크래시(예외) 없이 **원시 `out32`가 달라지고 실제 코퍼스 출력/슬롯 배치가 파손됨**(이식 방어; `% nodes.length` 우연 충돌 허용)을 단정.
   2. **무상태·동시성·왕복·패리티 (`P2-3`, `D7`, `P2-22`, `P2-24`, `P2-25`)**:
      - Engine `0`/`1`/`2` 각각의 임의 `prog`/`target` 역합성 → 실행 왕복(`out32 === target`) + 다중 홉 연쇄 테스트.
      - 경계 fallback 테스트: `N = 128/129/256/257/361/362`, `Map` 캡처 실패, `N > 128` + `Map` 캡처 실패 시 비혼돈 종단 fallback.
      - 서로 다른 분기 입력 반복 호출, 깊은 재귀, 네이티브 콜백 재진입, `Promise.all` 병렬 비동기 호출이 네이티브와 100% 일치 + `runtime/chaos/` ↔ standalone emitter 고정 벡터 패리티(엔진 `0`/`1`/`2` 및 1·2·3-hop 강제 훅).
   3. **핫 루프 진입 0건 (정적 + 동적 이중 검증)**: 정적으로 `loopDepth >= 1` 블록 내 `Op.CHAOS_JUMP` 0개 + 동적 런타임 카운터 `0`.
   4. **패커 v4 + `INV-C1` + 선택 모드 재배치 + 결정성 + 다양성 (`P2-23`, `P2-26`)**: v4 왕복·v2/v3 거부 테스트, literal/packed 패리티, 선택 모드 + chaos + 함수 id 재배치 후 첫 활성화 통과 + `chaos` `prog` 1바이트 변조 시 `RangeError`, `PreparedModule` JSON 왕복 바이트 동일성, 2시드 혼돈 프로그램 변이 확인.
   5. **크기 게이트 & `fast` Golden Hash (`P2-20`, `P2-26`)**: `fast` 픽스처 3종의 출력 **golden SHA-256 해시 고정**(회귀 차단), `balanced ≤ 10 KB`, `hardened ≤ 20 KB` (min+gzip, [BENCH_GATES.md](./BENCH_GATES.md) §3.3의 교차 엣지 다수 worst-case 픽스처 포함).

### 4.13 `M2.4` `NodePool` 지연 스폰·실링·Pin LRU Wipe 설계 계약 (`P2-2`, `D12`~`D14` 확정)

> **상태**: 구현 완료(`M2.4`, 2026-12-03). 검증은 `pool-seal.test.ts`(실링·복호·암호문 다이제스트·변조), `pool-runtime.test.ts`(지연 스폰·Wipe·pin·soft-cap·패리티), `chaos-wire.test.ts`(v4 왕복·v2/v3 거부), `preset-mesh.test.ts`(literal/packed 실행), `size-gate.test.ts`(golden·예산)가 담당한다.
> - **범위 확정 (`D12` = (a))**: `M2.4`는 `NodePool`(0→지연 스폰, `INV-C1` 체인 기반 **`code-only` 노드 실링/1회 복호화**, `pins === 0` LRU `fill(0)` Wipe, soft-cap, `ensureNode`)에 집중한다. 노드별 ISA opcode 치환 LUT·`data` 키 블라인딩·`control` 핸들러 컴포저는 별도 후속 단계로 분리한다.
> - **프리셋 기본값 (`D13` = (a), `D14` = (a))**: `maxResidentNodes`는 public 옵션이 아니라 프리셋 유도 내부 기본값으로 두며, 기본 메쉬에서 상시 스래싱을 막기 위해 `max(2, 기본 K)` 이상으로 잡는다 — **`fast`: 비활성**, **`balanced`: `4`**(기본 `K=3`), **`hardened`: `4`**(기본 `K=4`). 기본 `K`는 아키타입 수(`3`/`4`)를 유지하고(`D14`), LRU 압박·soft-cap 검증은 내부 테스트 훅(`VmRunOptions.pool` 주입 / `EmitRuntimeOptions.maxResidentNodes` + 다중 노드 프로그램)으로 수행한다.

1. **실링 범위 (`code-only`) 및 `INV-C1` 체인 키 공식**:
   - **실링 범위 한정**: `M2.4`가 실링하는 대상은 분할 함수(`fn.nodes`)의 **`node.code`(`Uint16Array`) 전용**이다(`VmNodeCode.sealed?: boolean`). `node.consts`(문자열·숫자·정규식)와 `node.permutation`(`nodes[0].y` 및 비혼돈 `y`)은 `_P`에 평문으로 남는다. `fn.code`는 `nodes[0].code`와 같은 실링 버퍼를 가리키도록 재바인딩해 메쉬 함수의 평문 복제본을 남기지 않는다. 따라서 `M2.4`의 메모리 보호 범위는 **"미방문/퇴거된 Cold 노드의 바이트코드(`node.code`) 평문 미상주"**로 한정한다.
   - **경로 비의존 DAG 체인 키 (`INV-C1`, `O(1)` 지연 스폰)**:
     - 함수 `fnId`의 노드 `k`(`0..K-1`)에 대해 선행 다이제스트 `prevDigest(k)`는:
       - `k === 0`: `fn.chaos !== undefined && fn.chaos.length > 0 ? digestChaos(fn.chaos, DIGEST_SEED) : DIGEST_SEED`
       - `k > 0`: `fn.nodes[k - 1].digest` (**실링된 `node[k - 1].code` 위에서 계산된 최종 다이제스트**)
     - 워드 스트림 시드: `key(fnId, k) = digestMix(digestMix(prevDigest(k), fnId), k) || 0x6d2b79f5`
     - 실링·복호화(동일 자기역원): `st`를 `key(fnId, k)`로 초기화하고 각 워드 `i = 0..code.length - 1`에 대해 `st = xorshift32(st)`, `out[i] = code[i] ^ (st & 0xffff)`.
   - **암호문 다이제스트 & 비파괴 복호화**:
     - `digestNode` / `verifyProgramIntegrity` / standalone `_vf`는 **저장된 실링 암호문 `node.code`**를 해시한다.
     - `sealProgramNodes(program)`는 각 노드 `k = 0..K-1`을 순서대로 ① `prevDigest(k)`로 `key(fnId, k)` 유도 → ② 새 `Uint16Array`에 `sealed_k` 생성 → ③ `digest_k = digestNode({ ...node, code: sealed_k }, prevDigest(k))` 계산으로 `node.code`와 `node.digest`를 원자적으로 확정한다.
     - `NodePool.acquire(fnId, k)`는 **절대 `_P[fnId].n[k].c`를 제자리에서 복호화하지 않고 항상 새 `Uint16Array`를 할당·반환**한다. 덕분에 `_vf` 재검증과 `fill(0)` Wipe 이후의 결정적 재스폰이 깨지지 않는다.

2. **컴파일 파이프라인 순서 및 단일 TS 소스 (`D7` 패턴)**:
   - **파이프라인 순서 고정**:
     `compileMeshModule (평문, chaos 적용) → [selective: mergeSelectivePrograms + relocateFunctionIds (평문)] → validateProgram (평문) → sealProgramNodes (code 실링 + 최종 암호문 INV-C1 다이제스트 확정) → packProgram / emitStandaloneRuntime`
   - **분석·검증의 암호문 오독 방지**: `packages/core/src/runtime/pool.ts`에 `unsealNodeCode(node, fnId, nodeIndex, prevDigest)`와 `NodePool` 단일 TS 소스를 둔다. `emitStandaloneRuntime` 내부의 `collectUsedOpcodes`·`collectEngineCases`·`detectRuntimeFeatures`와 `validateProgram`은 `node.sealed === true`인 노드를 만나면 반드시 `unsealNodeCode`로 복호화한 뷰를 스캔한다. 따라서 이미 실링·역직렬화된 `VmProgram`을 `emitStandaloneRuntime`이나 `validateProgram`에 직접 넘겨도 암호문을 opcode로 오독하지 않는다.

3. **`NodePool` 자료구조, `pins` 수명, 원자적 전이 및 비동기 회수 (`P2-2`)**:
   - **키와 엔트리**: `Frame`에 `fnId: number`를 추가한다. 풀 키는 `fnId * 65536 + nodeIndex`, 엔트리는 `{ code: Uint16Array, pins: number }`이며 JS `Map`(standalone에서는 IIFE 초기화 시 캡처한 `Map` 메서드 `.call` 사용)의 삽입 순서로 LRU를 관리한다.
   - **원자적 노드 전이 및 자기 점프 규칙**:
     - **자기 점프 (`targetIndex === currentIndex`)**: `MESH_JUMP`, `CHAOS_JUMP`, `catch`에서 목적지가 현재 노드와 같으면 **`acquire`와 `release`를 모두 생략**하고 기존 `pins`와 복호화된 `frame.code`를 그대로 유지한다(자기 퇴거 방지).
     - **타 노드 전이 (`targetIndex !== currentIndex`)**: ① 슬롯 리맵·혼돈 홉 실행을 먼저 완료 → ② `const nextCode = pool.acquire(fnId, targetIndex)` → ③ 비예외 프레임 커서 교체(`frame.nodeIndex`, `frame.code`, `frame.consts`, `frame.en`) → ④ `pool.release(fnId, prevIndex)`. ②와 ④ 사이에 예외가 발생할 수 있는 경로가 생기면 `pool.release(fnId, targetIndex)`로 롤백한다.
   - **프레임 종료 및 비동기 폐기 회수**:
     - `RET`와 예외 언와인드의 매 `frames.pop()`마다 `pool.release(popped.fnId, popped.nodeIndex)`를 호출하고, 복귀 `caller`에 방어적 `pool.ensureNode(caller.fnId, caller.nodeIndex)`를 확인한다.
     - `AWAIT` 정지 중에는 현재 프레임과 호출 스택 하위 프레임의 `pins`를 유지하며, 재개(`resumeAsync`/`_ra`) 시 `pool.ensureNode(frame.fnId, frame.nodeIndex)`로 상주·커서 재바인딩을 확인한다.
     - **비동기/치명적 중단 일괄 회수 (`releaseExecution`)**: `drive`/`startAsync`/`resumeAsync`(standalone `_dr`/`_sa`/`_ra`)에서 reject·내부 `RangeError` 등으로 `Execution`이 종료·폐기될 때 `frames`에 잔여 프레임이 남아 있으면 `releaseExecution(frames)`가 모든 잔여 프레임의 `pins`를 빠짐없이 해제한다. *(영원히 settle되지 않는 pending `Promise`는 `RUNTIME_CONTRACT.md §2.3`과 동일하게 soft-cap 하에서 핀을 유지한다.)*
   - **풀 수명과 주입 훅**: standalone은 IIFE 인스턴스당 단일 `NodePool`을 소유하고(로드 직후 `activeNodes === 0`), `runVm`은 `RuntimeContext` 단위로 풀을 만들되 `VmRunOptions.pool`로 주입할 수 있다. 주입된 풀은 호출 사이에 재사용되며 `activeNodes`/`totalPins`/`spawns`/`evictions`/`softCapOverflows`를 관측할 수 있다.
   - **LRU 퇴거 & `fill(0)` Wipe**: `acquire`와 `release` 모두 완료 시점에 `evict()`를 호출한다. `pool.size > maxResidentNodes`인 동안 가장 오래된 **`pins === 0`** 엔트리만 찾아 `entry.code.fill(0)`으로 제로화한 뒤 `delete`한다. 모든 상주 노드가 `pins > 0`이면 **soft-cap 일시 초과**를 허용하고 즉시 반환한다.

4. **직렬화·와이어 포맷 v4 (Pre-1.0 단일 버전)**:
   - **Literal 출력 (`emit/serialize.ts`)**: `node.sealed === true`일 때만 노드에 `l:1` 필드를 방출한다.
   - **Packed 와이어 포맷 v4 (`pack/serialize.ts` + `emit/unpack.ts`)**: Pre-1.0 단일 버전 정책(§4.10)에 따라 헤더 버전을 **`u8 version = 4`**로 올리고 기존 `v2`/`v3` 호환 분기를 제거한다. `nodeFlags`(`u8`)의 bit 3 **`NODE_FLAG_SEALED = 8`**로 실링 여부를 기록하며, 리더(`deserializeProgram` 및 standalone `_u`)는 `version !== 4`를 즉시 `RangeError`로 거부한다.
   - **디코더 트리셰이킹 & `fast` 기준선**: standalone `_u`는 `hasChaos`/`hasNodePool`에 따라 `rq`와 `if (f & 8) o.l = 1;`을 조건부 방출한다. `fast` literal 출력은 바이트 단위 불변이며, `fast` packed golden SHA-256은 `version = 4` 헤더와 `_u` 버전 검사(`!== 4`) 변경분을 반영해 재고정한다. 번들 크기 증가는 0 B다.

5. **`M2.4` 4축 검증 게이트**:
   1. **0→지연 스폰**: 호출 전 `activeNodes === 0`, 미방문 Cold 노드 `spawns === 0`, `unsealNodeCode` 공유로 `collectUsedOpcodes`/`validateProgram`이 실링된 프로그램에서도 정상 동작.
   2. **LRU `fill(0)` Wipe & 재스폰**: `maxResidentNodes = 1~2` + `nodeCount = 6..12`에서 퇴거된 `Uint16Array` 참조가 전부 `0`으로 덮임을 단정 + 재진입 시 재스폰·네이티브 동등성 확인 + 자기 점프(`target === prev`) 무퇴거 확인.
   3. **Soft-Cap & 비동기/예외 Pin 무누수**: `Promise.all` 다중 `await` 정지(`> maxResidentNodes` 노드 동시 핀)에서 `softCapOverflows > 0`, 핀된 노드 퇴거 `0`, 전체 정산(resolve 및 reject 경로 모두) 후 `totalPins === 0`; 재귀·예외 언와인드·네이티브 콜백 재진입·`releaseExecution` 중단 경로 후 `totalPins === 0`.
   4. **패리티·무결성·크기**: `runVm`↔standalone(literal+packed) 패리티(단일 `NodePool` + `Map.prototype` 패치 내성 포함), 실링 암호문 1비트 변조 시 `_vf` `RangeError`, v4 리더의 구버전(`v2`/`v3`) 거부, `fast` literal golden SHA-256 불변(`fast` packed golden은 `v4` 1바이트 헤더 갱신 후 재고정), `balanced ≤ 10 KB` / `hardened ≤ 20 KB`.

### 4.14 `M2.5` 양방향 `env` 브릿지 및 `G-2` 종결 계약 (`P2-9`, `D15`~`D17` 확정)

> **상태**: 구현 완료 — `env` 접근자·`PreparedModule` v2·`runtimeFnName`·불변 쓰기 `TypeError`·`with`/직접 `eval` 거부를 반영했다. 계약 범위는 **ESM(항상 strict)과 `"use strict"` 스크립트**다. sloppy 스크립트는 selective 타깃을 strict 모듈로 lowering하므로 조용한 쓰기 실패와 `this` 박싱이 보존되지 않는다([RUNTIME_CONTRACT.md](./RUNTIME_CONTRACT.md) §3.1).

1. **외부 바인딩 쓰기 분류 및 불투명 값 전달 (`A1`, `A6`)**:
   - `frontend/selector.ts`는 `ScopeGraph`에서 타깃 서브트리 외부에 선언된 확정 바인딩(`ref.bindingId !== null && !subtree.has(binding.scopeId)`)을 수집한다.
   - **불변(`assignable: false`) 판정**:
     ```ts
     const scope = scopesById.get(binding.scopeId)!;
     const readOnly =
       binding.kind === 'const' ||
       binding.kind === 'import' ||
       (binding.kind === 'arguments' && scope.strict) ||
       scope.kind === 'function-name' ||
       scope.kind === 'class';
     const assignable = !readOnly;
     ```
     - `import` 바인딩 쓰기는 파스 오류가 아니라 런타임 `TypeError: Assignment to constant variable.`이다(V8 확인). `const`도 sloppy에서 동일하게 던진다.
     - `arguments`는 **strict에서만 불변**이다. ESM/strict에서 `arguments = ...`는 SyntaxError이고, sloppy에서는 정상 대입이므로 `scope.strict` 조건을 둔다.
     - 외부 `class Foo {}` 선언(`scope.kind !== 'class'`)은 `let`-like로 `assignable: true`, 클래스 본문 내부의 자체 이름(`scope.kind === 'class'`)은 `function-name`과 함께 `assignable: false`로 묶는다(`A6`).
   - **`arguments` / `this` 불투명 값 전달 (`A1`)**: 화살표 타깃이 외부 네이티브 함수의 `arguments`를 캡처하면 거부하지 않고 `assignable: false` 불투명 값으로 전달한다. `standaloneSource`가 `function __vmify_factory()`로 감싸면 팩토리 자신의 `arguments` 바인딩이 캡처를 오염시키므로, 외부 `arguments`를 캡처하는 **화살표 타깃 전용**으로 **`const __vmify_factory = () => (${stripped});` 형태를 고정**한다. 이 형태는 `fn0`(모듈) / `fn1`(화살표 팩토리) / `fn2`(타깃) 인덱스를 유지해 `mergeSelectivePrograms`의 `sub.functions[2]` 불변식을 보존하며, 감싸지 않는 "최상위 화살표" 형태는 타깃을 `fn1`로 옮기므로 금지한다. `arguments`는 별도 특례 없이 `_lg(ctx, "arguments")`의 own-property 조회로 해석하고, env에 없으면 기존 전역 경로가 `ReferenceError`를 던진다(모듈 최상위 `arguments` 보존). `this`는 `isArrow` creation-time `thisVal` 경로를 유지한다. 필수 테스트: `arguments`+`this` 동시 캡처, 중첩 화살표, `callee` `TypeError`, 모듈 최상위 `arguments` `ReferenceError`.
   - **명시적 거부 (`UnsupportedSyntaxError`)**: `with`는 `ScopeDiagnostic`에 `end`를 추가해 **타깃 범위를 감싸는 `WithStatement`만** 거부한다(모듈 다른 위치의 `with`로 과잉 거부하지 않는다). 직접 `eval(...)` 호출(`callee.type === 'Identifier' && callee.name === 'eval'`)은 타깃 서브트리에서만 거부한다. 그 밖의 외부 `var` 재선언은 스코프 분석이 이미 확정한 바인딩을 그대로 사용하므로 별도 거부 규칙을 두지 않는다.

2. **`env` 접근자 서술자, 이름 충돌 단일 소스, 인플레이스 생성 (`A2`, `A3`, `A4`)**:
   - **접근자 서술자 (`A2`)**: 스텁이 생성하는 `env` 객체는 반드시 `Object.defineProperties(Object.create(null), { ... })`로 생성하며 모든 항목에 **`enumerable: true, configurable: false`**를 부여한다(`delete env.x`가 strict에서 `TypeError`를 던지도록 보장하고 `Object.prototype` 충돌을 차단). `assignable: true`면 **`get: () => x, set: (__v) => { x = __v; }`**, `assignable: false`면 **`get: () => x`**만 정의한다. **화살표 접근자를 강제**한다 — 메서드 단축 문법(`get() { return arguments; }`)은 게터 자신의 빈 `arguments`를 바인딩해 외부 `arguments` 캡처(`A1`)를 깨뜨리기 때문이다. **`writable`은 접근자 서술자 필드가 아니므로 방출하지 않는다**(`assignable`은 스키마 플래그 이름일 뿐이다).
   - **불변 쓰기 실패 (`A6`)**: `_sg`와 `storeGlobalValue`는 `env`/`globalLexical`의 불변 바인딩 쓰기에 대해 strict 여부와 무관하게 `TypeError("Assignment to constant variable.")`를 던진다(sloppy에서도 네이티브가 던진다). 현재 `_sg`의 `&& st` 게이트와 `"Cannot assign to read only property"` 메시지는 교체 대상이다.
   - **env 생성 시점 결정**: env 객체는 **스텁 호출마다** 생성한다. 선언 타깃은 `export`/호이스팅/인플레이스 치환을 보존해야 해서 IIFE로 감쌀 수 없고, 표현식·화살표만 호이스팅하면 코드 형태가 둘로 갈라져 크기·검증 비용이 늘어난다. getter는 라이브이므로 정확성은 동일하고 비용은 캡처를 가진 타깃에만 국한된다. 후속 최적화는 `A4` 불변식을 깨지 않는 범위에서 별도 결정한다.
   - **이름 충돌 단일 소스 (`A3`)**: 예약 집합을 두 개로 분리한다.
     - `STUB_LOCAL_RESERVED = { "__a", "__v" }` + `_0.._n` 파라미터 패턴: 스텁 본문에서 실제로 캡처 이름을 가릴 수 있는 이름이다. `buildStub`은 파라미터명·화살표 rest명·setter 인자명을 생성할 때 **`capturedOuter` 이름 집합과 이 집합의 합집합을 피한다.**
     - `TOP_LEVEL_RUNTIME_BINDINGS = { "__vmify_run" }`: 삽입되는 런타임의 최상위 바인딩이다. `ScopeGraph`를 보유한 **`prepareIR`가** 모듈 최상위 바인딩과 타깃을 감싸는 모든 외부 스코프 바인딩을 피하는 결정적 이름(`__vmify_run`, 충돌 시 `__vmify_run_1` 등)을 1회 계산해 `PreparedModule.runtimeFnName`에 저장하고, `synthesizeFromIR`는 재파싱 없이 이를 스텁과 런타임에 동일하게 사용한다(full 모드는 타깃이 없으므로 모듈 최상위 바인딩만 회피).
     - 런타임 IIFE 내부 식별자(`_P`, `_u`, `_mf` 등)는 스텁과 다른 스코프이므로 예약 집합에서 제외한다(목록 비대화·드리프트 방지).
   - **인플레이스 스텁 생성 (`A4`)**: `buildStub`은 `"use vmify"` 타깃을 **원본 소스의 렉시컬 캡처 지점(예: `for (let)` 루프 본문)에서 인플레이스로 치환**하며, 스텁이나 `env` 객체를 상위 함수 프롤로그로 호이스팅하지 않는다. 현재 구현을 회귀 테스트로 고정하며, `for (let)` 반복별 바인딩 신선도를 보장한다.

3. **`PreparedModule` 스키마 v2 (`D15` = (a), Pre-1.0 단일 스키마)**:
   - `PreparedTarget`의 `capturedOuterNames: string[]`를 **`capturedOuter: { name: string; assignable: boolean }[]`**로 교체하고(`kind` 등 예약 필드는 넣지 않는다, `name` 오름차순 정렬로 JSON 왕복 결정성 유지), `PreparedModule`에 **`runtimeFnName: string`**을 추가한다(`A3`).
   - `PreparedModule.schemaVersion`을 **`2`**로 올리고, `synthesizeFromIR`는 `schemaVersion !== 2`(구 `schemaVersion: 1` 포함) 입력을 즉시 `RangeError`로 거부한다(Pre-1.0 단일 버전 정책).

4. **`G-2` 3축 최종 종결 계약 (`D16` = (a), `D17` = (a), [BENCH_GATES.md](./BENCH_GATES.md) §3.4·§4)**:
   - **기본 `K` 확정 (`D16`)**: 기본 `K`는 아키타입 수(`balanced` `3`, `hardened` `4`)를 유지하고 `nodeCount` 상한(`16`/`32`)으로 옵트인 확장한다. 기본 설정(`K=3/4 ≤ maxResidentNodes 4`)에서는 퇴거가 발생하지 않으므로, 기본 프리셋의 "Cold 노드 평문 비상주" 보장은 **미방문 노드에 한정**된다([ADR-0005](./adr/0005-role-archetypes-and-chaos-canopy.md) §5). LRU 경로는 **`nodeCount = 8..12` LRU 퇴거·Wipe·재스폰 테스트를 CI 필수 게이트로 고정**한다.
   - **축 ① 시맨틱 (`A5` 포함)**: 양방향 `let`/`var`/복합할당/구조분해 대입/`export let` live binding/네이티브 `for (let)`/반환 클로저·`async` 후속 쓰기/`const`·`import`·`class` 내부 이름·`function-name` 쓰기 `TypeError`(strict 기준)/화살표 외부 `arguments`·`this` 값 전달/**외부 바인딩 TDZ 읽기·`typeof TDZ` `ReferenceError` 및 미해결 전역 `ReferenceError`·`typeof undeclared === "undefined"`(`A5`)**/섀도잉 충돌(`_0`, `v`, `__a`)/`__vmify_run` 최상위·감싸는 스코프 충돌 회피/`with`·직접 `eval` 거부 + 메쉬 `for (let)` 캡처 회귀.
   - **축 ② 성능·크기**: [BENCH_GATES.md](./BENCH_GATES.md) §3.4의 `k-int-hash`/`k-array-scan` 회귀 임계값, `synthesizeFromIR` 20-시드 `p50`/`p95`, selective 스텁 크기 픽스처, 4픽스처 크기 게이트 및 팽창 배수. 현재 `packages/bench`에 프리셋 측정 경로가 없으므로 **측정 하네스 추가를 M2.5 산출물로 포함**하고, 임계값은 1차 실측 후 고정한다(§3.4의 `balanced`/`p95` 값은 잠정치).
   - **축 ③ 정적 저항성 (`D17`)**:
     1. **구간별 2시드 해밍 거리**(`seed: 1` vs `2`): 원시 번들 전체 비교는 헤더·런타임 구조에 지배되므로 실링 암호문 구간과 혼돈 데이터 구간으로 분해해 대응시킨다. `mesh/partition.ts`는 시드에 무관하므로 `(fnId, nodeIndex)`가 논리 노드와 1:1 대응한다.
        - 실링 `node.code` 암호문: `(fnId, nodeIndex)`로 대응시킨 실링 `Uint16Array` 워드끼리 직접 비트 XOR하여 **전체 비트 가중 해밍 비율**(함수별 단순 평균 금지)을 집계한다(`π_k` 역적용은 암호문에 불가능하고 복호화 후 역적용하면 시드 무관 평문이 되므로 적용하지 않는다; 비혼돈 함수의 `node 0`은 `prevDigest = DIGEST_SEED` 고정이라 `π_0` 차이만 반영되고, 혼돈 활성 함수와 `k ≥ 1` 노드는 `prevDigest` 자체가 시드별로 분기한다). 혼돈 활성 함수는 시드별 홉 삽입으로 **노드 코드 길이가 달라질 수 있으므로**, 실링 게이트는 **길이가 같은 노드만 비교하고 커버리지(비교 워드/최대 워드)를 함께 보고**한다(비혼돈 함수는 항상 길이가 같다). 길이가 다른 노드의 구조 변이는 `prog`/`ticket` 축에서 평가한다.
        - 혼돈 `prog` + `ticket`: 엣지/홉을 `(functionName, edgeId, hopIndex)`로 대응하고, `ticket`은 겹치는 홉의 XOR popcount 합 / 전체 비트로 집계한다.
        - 하한(실링 40%, `ticket` 30%)은 **구현 후 2시드 실측으로 고정**하며, 그 전에는 보고값만 기록한다.
     2. **동일 시드 결정성**: 반복 호출 및 `prepareIR → JSON 왕복 → synthesizeFromIR`의 바이트 동일성 강제.
     3. **아키타입 핸들러 비중복률 & 비진입 `y` 생략률(`100%`)** 보고.
     4. **평문 프로퍼티 키 노출 기준선 (`D17`)**: 측정 대상을 **정적 프로퍼티 키 집합**으로 정의한다 — 소스 AST의 비계산 `MemberExpression.property` 식별자, 객체 리터럴 비계산 키, 클래스 메서드·필드 이름의 합집합과 출력의 문자열 상수 교집합(소스 문자열 리터럴은 제외). Phase 2 기준선을 커밋하고 픽스처별로 **`노출 집합 ⊆ 기준선`**을 단정해 새 키 노출만 실패시킨다. `G-3` 키 블라인딩 착수 전까지 유지한다.

> **구현 메모 (`M2.5`)**:
> - `env` 접근자는 전부 화살표(`get: () => x`, `set: (__v) => { x = __v; }`)로 방출한다. 스텁 메타데이터 파라미터(`_0..`)·rest(`__a`)·setter 값(`__v`)이 캡처 이름과 겹치면 결정적 접미사로 회피하고, `runtimeFnName`도 `prepareIR`에서 1회 확정한다.
> - `_sg`의 env 저장 경로는 **선택적 타깃이 외부 바인딩을 캡처할 때만** 방출한다. `fast` 전체 모드 literal 바이트와 기존 G-1 golden을 보존하기 위해서다.
> - 외부 바인딩의 `++`/`--`는 `LOAD_GLOBAL`/`STORE_GLOBAL`로 lowering한다(`lowerUpdate`).
> - `D17` 실측(seed 1 vs 2): `balanced`(`nodeCount=3`) 실링 50.3%(커버리지 100%)·`ticket` 47.7%·`prog` 4/4, `hardened`(`nodeCount=4`) 실링 50.0%(커버리지 100%)·`ticket` 51.2%·`prog` 8/8. 하한 40%/30%를 그대로 확정한다. 평문 프로퍼티 키 노출 기준선(`mode: 'full'` + `packaging: 'literal'`)은 `KEY_EXPOSURE_BASELINES`에 고정하고 `exposed ⊆ baseline` 단방향 가드로 단정한다.
> - `synthesizeFromIR` 20시드 `p50 ≈ 1.05 ms`, `p95 ≈ 1.50 ms`(이 개발 머신, 20회 워밍업 후).

### 4.15 `G-2.5` StackBackend 노드 계약 (`D18`~`D23` — 보류 / Deferred)

> **상태**: **보류 (Deferred, 2026-12-03)** — 교과서적 스택 서브 ISA 9종(`D19`~`D23`)과 블록 로컬 스택 스케줄러는 영구 유지보수 비용 대비 보안·AI 저항성 편익이 낮아 Phase 2.5 단독 구현을 보류하고 **Phase 3(`G-3`)로 직행**한다. `D18`의 노드 단위 리라이트 경계만 Phase 3(`M3.1` 노드별 ISA LUT·키/문자열 블라인딩 등)의 기반으로 흡수한다. 아래 설계 명세는 재검토 시 참고 기록으로 보존한다([ADR-0006](./adr/0006-stack-backend-and-mesh-plugin.md)).

1. **백엔드 경계 (`D18`)**: `compileMeshFunction`은 노드별로 `VmBackend`를 선택하고, `NodeRewriteContext`에 전체 함수 CFG의 `hotBlocks`와 `slotReads`(`countSlotReads(plan.fn)`)를 함께 전달한다. `hotBlocks`는 **리라이트 전 함수 전역 원본 블록 id**이며 `MeshNodeView.localToGlobal`로 노드 블록을 매핑해 판정하고, `slotReads`는 **π 적용 전 논리 슬롯 id**다. 현 `MeshFunctionPlan`은 hot set을 반환하지 않으므로 `planMeshFunction`/`MeshFunctionPlan` 확장 또는 `computeLoopDepths` 결과 전달이 필요하다. 백엔드가 반환한 노드 로컬 `FunctionIR`을 공유 `Assembler`로 조립하며, 스택 백엔드가 리라이트한 노드는 `emitBlocks`에서 레지스터 peephole `superops`를 건너뛴다(`reads: undefined`). `RegisterBackend.rewriteNode`는 identity이고 `engineId(archetype)`는 아키타입 id(`0..3`)를 반환한다. `StackBackend`는 `engineId()`로 **`STACK_ENGINE_ID = 4`**를 반환한다. `mineSuperoperators`/`compileNode` 아티팩트 경로는 향후 자기 직렬화 백엔드용으로 유지하며 내장 메쉬 경로에서는 호출하지 않는다.

2. **스택 서브 ISA (`D19`)**: `data` 노드는 프로퍼티·배열 연산만 스택 형태로 실행하는 하이브리드 노드다. `OPS` id `89..97`을 추가한다.

   | id | opcode | operands | stack effect |
   | :---: | :--- | :--- | :--- |
   | 89 | `PUSH` | `R` | `… → …, v` |
   | 90 | `PUSHC` | `C` | `… → …, k` |
   | 91 | `POP` | `W` | `…, v → …` |
   | 92 | `GET_PROP_S` | — | `…, obj, key → …, value` |
   | 93 | `SET_PROP_S` | `I` | `…, obj, key, value → …` |
   | 94 | `DEL_PROP_S` | `I` | `…, obj, key → …, boolean` |
   | 95 | `ARR_PUSH_S` | — | `…, arr, value → …` |
   | 96 | `OBJ_SPREAD_S` | — | `…, target, source → …` |
   | 97 | `IN_S` | — | `…, obj, key → …, boolean` (pop `key`, `obj`) |

   - `OPS`는 89개 → **98개**, §4.8 서로소 합계는 94개 → **103개**, `data`는 13개 → **22개**가 된다. 다른 아키타입 수는 변하지 않는다.
   - `PUSH`/`POP`의 슬롯 피연산자는 `π_k` 치환과 `validateProgram` 범위 검사의 대상이다. 스택 opcode는 슬롯 피연산자가 없다.
   - 스택 핸들러는 레지스터 핸들러와 **동일한 `Reflect` 순서·예외 타입·메시지**를 사용한다. `SET_PROP_S`/`DEL_PROP_S`의 strict 플래그는 즉시값으로 전달한다. `IN_S`는 IR의 `(key, obj)`와 혼동되지 않도록 top=`key`, 아래=`obj`로 고정한다(`pop key, pop obj → Reflect.has(obj, key)`).
   - `LEN`/`LOAD_IDX`(손 조립·참조 VM 전용)와 `OBJ_NEW`/`ARR_NEW`/`NEW_REGEXP`/`ARRAY_REST`/`OBJECT_REST`는 스택 형태를 추가하지 않고 레지스터 형태로 혼합한다.
   - **`IrOp`·어셈블러 계약**: `ir/types.ts`의 `IrOp`에 `PUSH`/`PUSHC`/`POP`/`GET_PROP_S`/`SET_PROP_S`/`DEL_PROP_S`/`ARR_PUSH_S`/`OBJ_SPREAD_S`/`IN_S` 9종을 추가한다(`IrOp` 75 → **84**). `SET_PROP_S`/`DEL_PROP_S`는 `fn.strict`를 즉시값으로 방출한다. `Assembler`에 대응 메서드를 추가하고, `register.ts`의 `assembleOp`와 참조 `runVm`의 opcode `switch`가 같은 9종을 처리해야 한다. `emitter-parity.test.ts`는 직접 조립한 `FunctionIR` 픽스처로 두 런타임을 비교하며, 기존 예외 `LEN`/`LOAD_IDX` 외 추가 예외를 두지 않는다.

3. **스케줄러 (`D20`)**: 각 기본 블록에서 bottom→top 단일 사용 임시 슬롯 배열 `S`와 보류 상수(`CONST → PUSHC` 퓨전)를 유지한다.
   - **단일 사용 상주**: `slotReads(dst) === 1`이고 같은 블록 내에서만 소비되는 임시 슬롯만 unspilled로 `S`에 남긴다. 다중 사용(`slotReads > 1`)이거나 블록 외부·`catch`에서 읽힐 수 있는 결과는 즉시 `POP dst`로 슬롯에 물질화한다.
   - **`CONST → PUSHC` 퓨전**: 단일 사용 `CONST dst, k`(3w)가 같은 블록의 화이트리스트 op 피연산자로만 소비되면 보류했다가 소비 지점에 `PUSHC k`(2w)를 방출한다.
   - **다중 피연산자 push**: 2~3항 op는 push 전에 매몰된 피연산자·중복 슬롯(`obj[obj]`, `arr.push(arr)`)을 먼저 flush한 뒤, 첫 피연산자가 top이고 뒤 피연산자와 중복되지 않을 때만 in-place 소비하고 나머지는 `PUSHC`/`PUSH`로 순서대로 올린다.
   - **비화이트리스트 op·terminator 경계**: 비화이트리스트 op 및 모든 terminator 앞에서 `S`를 역순 `POP`해 높이 0으로 만들고 보류 상수를 물질화한다. 따라서 블록·노드·핸들러·`await` 경계에서 스택 상태를 전달하지 않는다.
   - 동일 `(IR, seed)`는 동일 바이트를 낸다(명령 순서 기준 결정적 스케줄링).
   - 최대 깊이 `64` 초과 또는 스택 형태 예상 워드 수가 레지스터 형태 이상(`stackWords >= regWords`)이면 해당 노드를 폴백한다.

4. **런타임 (`D21`)**: `CallFrame.stack`은 스택 op의 첫 실행에서 `[]`로 지연 생성한다. `catch` 진입, `MESH_JUMP`/`CHAOS_JUMP`/교차 `catch`, `AWAIT`, `RET`/`THROW`에서 `stack.length = 0`으로 리셋한다(정상 경로에서는 이미 높이 0). underflow/overflow는 신뢰된 빌드 산출물 전제로 런타임 검사하지 않고, `StackBackend`의 정적 높이 검증이 보장한다. `NodePool`/에폭 Wipe는 스택을 대상으로 하지 않는다.

5. **선택·폴백 (`D22`)**: 내부 `MeshCompileOptions.stack?: boolean`은 **`hardened`만 기본 `true`**, `balanced`/`fast`는 `false`다. 후보는 `nodeArchetypes[i] === data`, 비동기 아님, `AWAIT` 없음, **모든 블록이 자연 루프(`context.hotBlocks`) 밖(Cold Path)**, 화이트리스트 op 1개 이상, 높이·비용 검증 성공이다. `hotBlocks`는 `localToGlobal`로 매핑한 원본 블록 id로 판정하고, `planMeshFunction`이 hot set을 노출하도록 확장한다. 실패 시 `RegisterBackend`로 결정적으로 폴백한다. `VmNodeCode.engine = 4`가 스택 노드를 표시하며 `archetypeName(4)`는 호출하지 않는다. 핫 데이터 루프의 스택화는 G-3 이후로 미룬다.

6. **출력·직렬화 (`D23`)**: `fast`는 스택 노드가 없어 literal golden과 packed 바이트가 불변이다. `hasStack`은 **사용 opcode에 스택 op가 있거나 어느 노드/함수의 `engine === 4`인 경우**로 판정한다(`detectRuntimeFeatures(program, used)`). `hasStack`일 때만 `_mf.stack`, 지연 생성 헬퍼, catch/전이 리셋, 엔진 4 팔을 방출하며, `needsSpread`는 `Op.OBJ_SPREAD`와 `Op.OBJ_SPREAD_S`를 함께 본다. 와이어 포맷은 `version = 4`를 유지하고 `engine` varint로 `4`를 기록한다. `INV-C1`은 `H(engine, code, π, prev)`에 엔진 id `4`를 포함한다. `collectEngineCases`는 엔진 4에 스택 팔 + 해당 노드가 사용하는 레지스터 팔을 합치며, `buildOpcodeCases`도 `used`에 스택 opcode가 있을 때만 해당 팔을 방출해 `emitter-parity.test.ts`의 `OPS` 전건 검증과 양립한다.

7. **`G-2.5` 게이트**: 시맨틱 100%, 엔진 4·레지스터 엔진 동시 존재(이종성), 블록 경계 높이 0·catch 리셋·`await` 제외, `π_k`/sealed/packed/`NodePool` 왕복, `hardened` 크기·속도 예산, `fast`/`balanced` 불변을 [BENCH_GATES.md](./BENCH_GATES.md) §3.5에서 판정한다.

### 4.16 Phase 3 (`G-3`) 다형성 메쉬·혼돈 수풀 v2·와이어 v5 계약 (`M3.0`~`M3.3`, `D24`~`D31` 구현 완료)

> **상태**: `M3.0`~`M3.3` 구현 완료(2026-12-04). 아키텍처 근거·완결 인터페이스·프리셋 표는 [ADR-0007](./adr/0007-phase3-polymorphic-mesh-and-chaos-v2.md)을 따른다. Phase 3는 **`M3.0`(구조화) → `M3.1`(ISA 치환·키 블라인딩·v5) → `M3.2`(Chaos v2·경계 얽힘) → `M3.3`(동적 슈퍼오퍼·MBA·병합 핸들러·G-3 종결)** 4개 마일스톤으로 순차 구현한다.

1. **`M3.0` 레지스트리 & 4단계 `MeshPipeline`(+3b 재어셈블) (`D24`~`D26`)**:
   - **4단계 + 3b 고정 순서**:
     1. **`IRPass`**: `planMeshFunction`(regions + `hotBlocks` + `nodeArchetypes`) → `D18` `NodeRewriteContext`(`hotBlocks`, `slotReads`) → `M3.2` Cold 경계 순수 `Int32` 연산 납치 후보 태깅(원본 블록 보존 + `HijackedEdgeOp` 사이드카) → `M3.3` 핫 루프 동적 슈퍼오퍼 마이닝(`DynamicSuperopTable`).
     2. **`NodePass` (pass A)**: `Assembler` 조립(논리 `Op` 0..88 + ephemeral superop id 128..135) → `π_k` 슬롯 치환 → 아키타입 엔진 배정 → `M3.1` 상수 풀 문자열·프로퍼티 키 블라인딩.
     3. **`EdgePass`**: `ChaosEngineRegistry` 기반 1~3-hop 혼돈 엣지 합성 → `M3.2` `InvertibleDag` 플랜 생성·납치 커밋 **결정**(적용은 3b) → 비진입 노드(`k ≥ 1`) 평문 `y` 생략.
     3b. **`NodePass` 재실행 (pass B)**: Engine 4에 배정된 `HijackedEdgeOp` 후보가 있는 함수만 `IRPass`를 `removeOps`와 함께 재실행하고 NodePass를 다시 어셈블한다. pass A의 `edgeKey = (fnId, sourceNode, sourceBlockId)`별 엔진 배정을 강제해 EdgePass를 재계획하며, `planMeshFunction` 결과와 `DynamicSuperopTable`은 pass A 값을 고정 재사용한다(재마이닝 금지). 재현 실패·예산 초과 시 pass A 결과로 원자적 폴백한다(어셈블된 `node.code` 사후 절단 금지).
     4. **`FinalizePass`**: `[selective] mergeSelectivePrograms + relocateFunctionIds` → `validateProgram` → **`analysis = analyzeProgram(program)`** → **`M3.1` 엔진별 ISA 치환(`remapProgramOpcodes`, `engineMaps` 사이드카 생성)** → `sealProgramNodes`(물리 `code` 실링 + 최종 암호문 `INV-C1` 다이제스트 확정) → `packProgram(v5)` / `emitStandaloneRuntime(sealed, { analysis, engineMaps, chaosPlans, superops })`.
   - **논리 ↔ 물리 `Op` 경계**: Stage 1~3b와 Stage 4의 `relocate`/`validate`/`analyzeProgram`은 항상 **논리 `Op` id**에서만 동작한다. `emitStandaloneRuntime`은 `options.analysis`가 주입되면 물리 코드를 재스캔하지 않으며, Wire v5에는 `opcodeMap`을 저장하지 않는다(standalone은 `case enc_e[op]:`로 직접 디스패치, `runVm` 물리 왕복 검증은 `VmRunOptions.engineMaps` 역표 사용).
   - **`ChaosEnginePlugin` 완결 계약**: 모든 혼돈 엔진(`0: braid`, `1: map-queue`, `2: gen-ping-pong`, `M3.2` `3: combinator-spine`, `4: invertible-dag`)은 `{ id, name, capabilities, fallbackTo?, createBuildPlan?, supports, synthesize, run, emitPrelude?, emitArm(ctx) }`와 완결 입출력 타입(`ChaosSynthesisInput`/`ChaosSynthesisResult`/`ChaosRunResult`/`HijackedEdgeOp`)을 1파일로 소유한다. `supports() === false` 또는 `synthesize() === null` 시 비순환 `fallbackTo` 체인으로 강등하고, 종단 실패·예산 초과 시 함수 단위 `MESH_JUMP` 폴백한다.
   - **선언적 `MeshProfileOverride` (`ObfuscateOptions.profile`)**: 중첩 `chaos?: Partial<MeshChaosProfile>` 부분 지정을 지원하며, 최종 유효 프로필을 `ObfuscateResult.metadata.profile`에 기록한다. `preset === 'fast'` + `profile` 조합과 `seal: true && integrity: false` 조합은 `RangeError`로 거부한다(`seal: false && integrity: true`는 평문 `INV-C1`으로 허용).
   - **`M3.0` 무회귀 게이트**: 기존 전체 테스트 스위트(35개 파일, 실행 테스트 922건 기준) 100% 통과, `fast` literal/packed golden SHA-256 불변, `ChaosEngineRegistry` 자동 패리티 하네스 도입.

2. **`M3.1` 엔진별 ISA 치환 · 문자열/키 블라인딩 · 와이어 v5 (`D27`, `D28`)**:
   - **엔진별 시드 치환 `case` 라벨**: 각 아키타입 엔진 `e`는 `deriveSubSeed(seed, 'isa:' + e)`로 엄격한 전단사 `enc_e[logicalOp] -> physicalOp`를 생성해 `node.code[pc]`와 standalone `switch (c[pc])`의 `case` 라벨·팔 순서를 함께 치환한다(핫 루프 `0 ns/op`).
   - **상수 풀 문자열·프로퍼티 키 블라인딩**: 빌드 시 `BlindedStringTable`이 고유 문자열을 `stringId`로 인터닝하고 마스크를 `deriveSubSeed(seed, 'str:' + stringId)`로 유도한다(노드 간 중복·인덱스 모호성 없음). `TAG_BLINDED_STRING`(8, masked UTF-16 코드 유닛)와 `TAG_BLINDED_STRING_WTF8`(9, masked WTF-8/CESU-8 바이트)이 `maskSeed`를 저장하므로 런타임 테이블이 필요 없으며, **언팩 또는 `NodePool` 노드 최초 스폰 시 `node.consts`로 1회 디코드**한다(핫 루프 프로퍼티 접근 `0 ns/op`). `mode: 'full'`은 번들 전체(`literal`/`packed`) 노출 `0건`, `mode: 'selective'`는 네이티브 호스트 코드·`buildEnv` 스텁 식별자를 제외한 VM 런타임·상수 풀 내부 노출 `0건`이 계약 범위다.
   - **Pre-1.0 단일 와이어 포맷 `version = 5`**:
     - `pack/wire.ts`의 `WIRE_VERSION = 5`로 1회 올리고 `version !== 5`(구 `v4` 포함)를 `RangeError`로 거부한다.
     - 상수 풀 태그 **`TAG_BLINDED_STRING = 8`**(`u32 maskSeed` + `varint byteLen` + masked UTF-16 코드 유닛)과 **`TAG_BLINDED_STRING_WTF8 = 9`**(`u32 maskSeed` + `varint byteLen` + masked WTF-8/CESU-8)을 추가한다. `profile.keyBlindingMode`(`utf16` 기본, `wtf8` 선택)가 모드를 고른다(`fast`는 `TAG_STRING = 5` 유지).
     - `fast` literal golden SHA-256은 100% 불변이며, `fast` packed golden SHA-256은 `M2.4` 선례와 동일하게 1바이트 헤더(`4 → 5`)·`_u` 버전 검사(`!== 5`) 변경분을 반영해 `M3.1`에서 1회 재고정한다(크기 증가 `0 B`).
     - `M3.2` 혼돈 엔진 id(`3`, `4`)·`HijackedEdgeOp`는 `VmChaosHop.engine`/`prog`에, `M3.3` 동적 슈퍼오퍼는 물리 opcode 워드에만 수납하므로 Phase 3 전체가 `version = 5`로 완결된다.

3. **`M3.2` Chaos Canopy v2 — `CombinatorSpine` · `InvertibleDag` · Kerckhoffs Judo ABI (`D29`)**:
   - **구현 단위**: `M3.2a` `CombinatorSpine` → `M3.2b` `InvertibleDag` → `M3.2c` Kerckhoffs Judo 2-pass. 각 단위는 독립 커밋이며 엔진 3·4는 프로토타입 게이트 통과 후 편입한다. 와이어는 `version = 5`를 유지하고 `hop.engine`의 `u8`만 `0..4`로 확장한다.
   - **Engine `3: CombinatorSpine`**: 고정 `Int32Array` 힙 위에서 `S`/`K`/`I`/`B`/`C` 무변수 그래프 축약 + 말단 델타 콤비네이터를 제로 할당으로 실행(`maxSlots = 256`, `MAX_REDUCTION_STEPS` 정적 종료 보장, ~300 B min+gzip). `prog` = `[stepCount, (tag, operand)*]`; `synthesize`는 `perm`을 인접 전치 합성으로 인코딩하고 `ticket`을 역산한다. 세 `SlotFile` 종류 왕복·레이아웃·`out32`·스텝 상한·제로 할당을 먼저 고정한다.
   - **Engine `4: InvertibleDag`**: 구조적 전단사 증명이 있는 `Int32` Atom 풀(홀수 곱셈 아핀, `rotl32`, **2-adic T-함수**(**출력 비트 $i$가 입력 비트 $\le i$에만 의존하는 성질을 이용한 비트 단위 삼각 역산, 최대 32스텝**), 상수 XOR, $SL(2,\mathbb{Z})$ 전단, ARX 혼합, 콴들 스텝)에서 `createBuildPlan`으로 `DagPlan`(깊이 3~5)을 조립하고 Boundary Melting으로 시드별 JS AST를 방출한다. `DagPlan`은 `EmitRuntimeOptions.chaosPlans`/`VmRunOptions.chaosPlans` sidecar로만 전달하고 와이어에는 싣지 않는다. Atom별 전단사 증명 + 경계값·10,000-벡터 양방향 왕복 + Taint Coupling을 검증하며, 5-스텝 Newton은 프로토타입이 전 구간 성립을 증명할 때만 허용한다.
   - **Kerckhoffs Judo ABI (`hardened`, `boundaryEntanglement: true`)**: `_ch`가 이미 `SlotFile`을 입출력하므로 새 ISA opcode 없이 동작한다. `IRPass`는 Cold Path(`B ∉ hotBlocks`)이면서 `try` 범위 밖인 `MESH_JUMP` 블록 말미의 순수 `Int32` 연산(`ADD_I32`/`SUB_I32`/`BIT_XOR`) 1~2개를 후보 사이드카로 태깅한다(**IR에 `ROTL` 없음**). `EdgePass`는 Engine `4` 배정 시 `edgeKey`와 `removeOps`만 확정하고, Stage 3b가 **원본 블록 id + op index** 기준으로 해당 함수를 재어셈블한 뒤 타깃 물리 슬롯(`π_B`) 디스크립터를 `hop.prog` 꼬리에 `[u16 count][u32 expectedMask][(opTag u8, dst' u16, a' u16, b' u16)*]`로 직렬화한다. 런타임은 `o[dst'] = (op(o[a'], o[b']) ^ m32 ^ expectedMask) | 0`으로 기록하고 `dst' >= o.length`인 엔트리는 건너뛴다(`m32 !== expectedMask`면 비즈니스 결과가 오염되는 바인딩). pass B는 pass A의 `forcedEdgeEngines`로 사이트·엔진 배정을 재현하며, 실패 시 pass A 결과와 원본 블록으로 원자적 폴백한다.
   - **엔진 풀·프로필**: enabled 풀에서 시드 기반 균등 선택. `balanced` = `[braid, map-queue, combinator-spine]`(1-hop), `hardened` = 5종(1~3-hop), `boundaryEntanglement`는 `hardened` 기본 `true`.

4. **`M3.3` 핫/콜드 분리 다형성 — 동적 슈퍼오퍼 · 핸들러 MBA · Fallthrough 병합 핸들러 (`D30`, `D31`)**:
   - **핫 루프 동적 슈퍼오퍼 (`balanced`/`hardened`)**: `VmProgram.superops?: readonly DynamicSuperopSpec[]`에 `{ id: 128..135, operands, steps: { op, dst, inputs }[] }`를 정의한다(`dst`/`inputs`는 피연산자 인덱스 `operand` 또는 핸들러 로컬 임시 변수 `temp`). 단일 사용 중간 레지스터는 `const _tN` 로컬로 접히고 직전 임시 변수를 소비하는 후행 `MOV`는 생성 스텝의 `dst`로 병합되어 바이트코드 폭과 슬롯 read/write를 함께 줄인다. `instructionSize`/`validateProgram`/`relocateCode`/`permuteCode`/`collectUsedOpcodes`/`analyzeProgram`이 선택적 `superops` 테이블을 조회한다. `isa/maps.ts`는 `128..135`를 포함한 256 전체 공간을 엔진별 전단사로 치환하며, standalone은 물리 `case enc[id]:` 핸들러를 방출하고 `runVm`은 `dec_e` 디코드 후 `program.superops`(또는 `VmRunOptions.superops`)를 순차 실행한다.
   - **사이트 계약**: `IRPass`는 핫 블록 안의 순수 32비트 ALU 2~3개 연속 구간만 마이닝하고, 중간 `dst` 1회 읽기·점프 타깃/핸들러/terminator 불포함·정적 슈퍼오퍼(`ROTL`/`XOR_USHR`/`ADD_JMP`) 및 납치 후보와의 비중첩을 강제한다. 최대 8개 스펙을 동일 접힘 레이아웃끼리 재사용하며, 사이트는 `(blockId, 원본 op index, sourceOps)`로 식별한다. pass B는 테이블을 재사용하고 `removeOps` 인덱스만 재기준화하며, 불일치 시 pass A로 폴백한다.
   - **핸들러 수준 경량 MBA (`hardened`)**: `ADD_I32`/`SUB_I32`/`BIT_XOR` 32비트 정수 핸들러로 한정한다. 선형 MBA 항등식 풀에서 시드로 변형을 고르며, 피연산자 1회 로드 + 타입/`Int32` 가드로 `NaN`·`undefined`·소수·문자열·`BigInt`·부수효과 `valueOf`까지 네이티브 JS와 100% 동일 시맨틱을 보장한다. 전 변형 × 경계/강제변환/1,000쌍을 검증하며 `runVm`은 정규 시맨틱을 유지한다.
   - **콜드 패스 다기능 병합 핸들러 (`hardened`)**: `enc_e`의 엄격한 전단사를 유지한 채 엔진 `0`/`1`/`2`의 동일 피연산자 시그니처(`W,R,R`/`W,R`/`W,C`/`W`) 2~3개 고유 물리 `case` 라벨을 **fallthrough 공유 본문**(`case P_A: case P_B: { const _p = c[pc]; ... }`)으로 병합하고 병합된 `ADD_I32`/`SUB_I32`/`BIT_XOR`에도 MBA를 보존한다(핫 루프는 인라인 동적 슈퍼오퍼 경로 유지). 병합 그룹과 팔 순서는 시드로 결정론적으로 고른다.
   - **`G-3` 검증 게이트**: standalone JS 벤치(`measureStandalonePreset`/`measureStandalonePair`; CI는 명령 수 감소·`balanced`/`hardened` 체크섬 일치, 벽시계 개선은 커밋 리포트로 판정), 3-노드 AST 슁글 가중 Jaccard(전체 `≤0.96`, 디스패처 `≤0.94`), 바이너리 섀넌 엔트로피(`≥ 7.0 bits/byte`), `packages/bench` 격리 `webcrack` 리포트(CI 제외)를 [BENCH_GATES.md](./BENCH_GATES.md) §3.6·§4에서 판정한다.

---

### 4.17 Phase 4 (`G-4`) 비동기 호핑·동기 파이버·Opt-in 하드닝 계약 (`M4.0`~`M4.6` 구현 완료, `D32`~`D38`)

> **상태**: `M4.0` 프로필 배선, `M4.1` 계약 스위트, `M4.2` async hopping, `M4.3` 동기 파이버, `M4.4` per-call 디코드, `M4.5` opt-in 하드닝, `M4.6` `G-4` 리포트·종결까지 완료(2026-12-04). 아키텍처 근거와 마일스톤은 [ADR-0008](./adr/0008-phase4-async-fiber-and-opt-in-hardening.md)을 따른다. Phase 4는 **계약 고정(M4.1) → 호핑(M4.2) → 파이버(M4.3) → per-call(M4.4) → opt-in 하드닝(M4.5) → G-4 종결(M4.6)** 순으로 확장했다.

1. **`M4.0` 프로필 스키마 (`MeshProfile`)**:
   - `asyncMeshHopping: boolean`, `asyncHopBudget: number` (`M4.2`, `0..8`), `fiberInterleaving: boolean`, `fiberSliceBudget: number`, `decoyRatio: number` (`M4.3`), `perCallDecode: boolean` (`M4.4`), `runtimeSynthesis: boolean`, `allowPreludeHop: boolean`, `tamperResponse: 'passive' | 'degrade' | 'trap'` (`M4.5`).
   - `profile`이 단일 정본이며 최상위 `ObfuscateOptions` 별칭과 충돌 시 거부한다. `M4.0` 기본값은 모든 프리셋에서 `false`/`0`/`128`/`'passive'`다. `M4.0` 당시 동작이 없던 필드는 마일스톤 태그와 함께 `RangeError`로 거부했고, `M4.5`에서 `runtimeSynthesis`/`allowPreludeHop`/`tamperResponse`까지 모두 배선됐다.
   - **wire v5 불변**: 파이버·호핑·per-call key는 `CallFrame` 런타임 상태이며 와이어 필드가 아니다. 새 ISA opcode도 추가하지 않는다.
2. **`M4.1` `AWAIT`/`finally` 계약 (`INV-T1~T4`)**:
   - `AWAIT`는 `frame.pc = resumePc`로 정지하고, rejection은 `awaitPc`로 재개해 같은 프레임의 `try/catch`가 관측한다. settle 시 `CallFrame.slots[dst]` 기록과 `finallyStack`/`abruptKind` 전이는 네이티브와 동일해야 한다.
   - 마이크로태스크 삽입 지점·순서, `finally` 로그, 동기 throw vs async rejection, 콜백 재진입(`Array.prototype.map`, `Array.prototype.sort`, `Promise.all`)을 native/`runVm`/mesh `runVm`/standalone 4자 비교로 고정한다(`async-contract.test.ts`, `M4.1` 구현 완료).
3. **`M4.2` 비동기 메쉬 호핑 (Mode B)**:
   - `MESH_JUMP`/`CHAOS_JUMP` 경계에서만 async 호출을 다음 노드로 핸드오프한다. 첫 `await` 이전 hop은 금지하고, `allowPreludeHop` 명시 시에만 예외를 둔다.
   - 핸드오프 수단은 **마이크로태스크 전용(`queueMicrotask` / `Promise.resolve().then`)**으로 시드 교차 선택하며, 호출당 `asyncHopBudget`(`1..8`)을 넘지 않는다. 한 호출에서 이미 방문한 노드로의 전이는 hop하지 않아 루프 back-edge hop이 0건이다.
   - 런타임 주입점은 `VmRunOptions.asyncHops`/`EmitRuntimeOptions.asyncHops = { budget, seed }`이며, 프로필은 `profile.asyncMeshHopping`/`asyncHopBudget`에서 이를 만든다. `runVm`과 standalone emitter는 같은 hop 수·순서·체크섬을 내야 한다(`async-hop.test.ts`, `M4.2` 구현 완료).
4. **`M4.3` 동기 파이버 + Decoy**:
   - 단일 비즈니스 호출이 `fiberSliceBudget`(기본 `128` VM 명령) 단위로 safe point에서 maintenance/decoy 보조 슬라이스를 동기 인터리빙한다. safe point는 `MESH_JUMP`/`CHAOS_JUMP` 전이 직후 한 곳이며, 대상 `pc`가 `handlers` try-범위 안이면 건너뛴다. hot loop는 노드 경계를 넘지 않으므로 hot loop 내부 safe point가 0건이다(wire v5 불변).
   - maintenance 슬라이스(슬라이스당 `max(1, budget >> 5)` step의 로컬 키 스케줄)와 decoy 슬라이스(전용 scratch 순수 `Int32`)는 business 슬롯을 읽거나 쓰지 않는다. `decoyRatio` 상한은 `hardened 0.35`/opt-in `balanced 0.15`/`fast 0`이며 누적 credit 회계로 `decoy / (business + maintenance + decoy) <= ratio`를 보장한다.
   - 런타임 주입점은 `VmRunOptions.fiber`/`EmitRuntimeOptions.fiber = { budget, ratio, seed }`다. `isAsync` 프레임은 슬라이스하지 않고 hop에 맡기며, `runVm`과 standalone emitter는 같은 슬라이스 수·회계·체크섬을 내야 한다(`fiber.test.ts`, `M4.3` 구현 완료).
5. **`M4.4` `perCallDecode` + epoch refCount**:
   - `perCallDecode: true`일 때만 packed `_u`/literal `_bs`가 블라인딩 문자열을 `{ masked bytes, maskSeed }` 레코드로 유지하고, `perCallKey = KDF(epochKey, epochId, fnId, callSeq)`와 함께 접근 시 현재 `CallFrame`의 노드 로컬 LUT로 지연 디코드한다(기본 OFF 경로는 `M3.1` 1회 평문 디코드 불변). wire v5 불변.
   - `perCallKey`는 호출별 LUT 도메인을 분리한다. 노드 전이·프레임 종료 시 LUT를 `fill(0)`하고, `EpochState.refCount`(프레임 단위)가 `0`이면 등록 LUT 전체를 소거한다. 정지 프레임은 계수에 남고, `NodePool`의 pinned `node.code`는 건드리지 않는다. `VmRunOptions.perCallStats`/standalone `perCallStats()`로 `calls`/`decodes`/`bytes`/`refCount`/`activeLuts`/`wipes`를 계측한다(`percall.test.ts`, `M4.4` 구현 완료).
6. **`M4.5` Opt-in 하드닝 (구현 완료)**:
   - Lv.2 `runtimeSynthesis`는 세션/에폭당 1회 `new Function` 조립, CSP 기본 경로 제외. M4.5에서는 **MBA 대상 산술 핸들러 3종(`ADD_I32`, `SUB_I32`, `BIT_XOR`)**만 합성하고 디스패처 골격은 static으로 유지한다. 소스는 마스킹 문자열로 방출하고 차단된 타깃에서는 inline 식 static 폴백 + 런타임 진단 상태(`synthesisMode: 'synthesized' | 'fallback-static'`)를 기록한다.
   - `tamperResponse` 기본은 `passive`다. `passive`는 `INV-C1` 불일치 시 통제된 `RangeError`로 중단하고 `debugger`·무한 루프가 없다. `degrade`는 검증을 무시하고 변조 코드를 실행하며, `trap`은 `debugger;` 후 `RangeError`를 던진다. `degrade`/`trap`은 `hardened` opt-in 전용이고 상호 배타다.
   - `allowPreludeHop`은 `asyncMeshHopping: true`에서만 허용하며 첫 `await` 이전 hop을 예외 허용하고 `metadata.profile`에 표식한다(`INV-T3` 규칙 2 예외).
7. **`G-4` 검증 (`M4.6` 구현 완료)**: 3프리셋 × `INV-T1~T4`, standalone 체크섬 패리티, 명령 수·크기 예산, decoy 비율 상한, `passive` DevTools 호환성, CSP/tamper 정적 검사를 통과했다. `reports/m4-gates.json`(3프리셋 `ns/op`·fiber/hopping·크기·CSP)과 `reports/m4-percall.json`(baseline 대비 비용·종료 상태)을 커밋하며 [BENCH_GATES.md](./BENCH_GATES.md) §3.7·§4에서 판정한다.

---

### 4.18 v2 기반 계층: `IrOpSpec`, 위생적 `JsAst`, IR 오라클 (`V2-1`)

> **상태**: `ir/spec.ts`, `js-ast/`, `ir/oracle.ts` 구현 완료(2026-12-04). 결정 근거는 [ADR-0009](./adr/0009-v2-architecture-and-migration.md) `D39`~`D41`이다.

1. **`ir/spec.ts` — IR 단일 정본 메타데이터**:
   - `IR_OPS: IrOpSpecTable`은 모든 `IrOp` 멤버에 대해 `archetype`/`pure`/`int32Closed`/`readSlots`/`writeSlots`/`contiguousWindow`를 제공한다. `IR_OP_META`는 `satisfies Record<IrOpName, IrOpMeta>`로 총체성을 컴파일 타임에 강제한다.
   - `readSlots`는 레거시 `countSlotReads`와 동일한 슬롯 집계를 내며, `writeSlots`는 `POST_INC`/`POST_DEC`의 `dst`+`target`, `INC`/`DEC`의 `target`, `CELL_SET`의 `cellSlot`을 포함한다. `readTerminatorSlots`/`writeTerminatorSlots`는 `JMP_IF_FALSE`/`RET`/`THROW`/`AWAIT`의 데이터 흐름을 고정한다.
   - `contiguousWindow`는 `ARR_NEW.startSlot+count`, `CALL*`/`NEW`/`CALL_SUPER`/`SUPER_CALL`의 `argStartSlot+argCount`, `MAKE_CLOSURE.cellStartSlot+cellCount`를 반환한다. 그래프 단계의 `fixedSlots`와 `π_k` 선확정은 이 값을 유일한 근거로 삼는다(`V2-2`).
   - `VOID`는 lowering이 방출하지 않는 **IR 전용 op**이다(단항 `void`는 `undefined` 상수로 하강). ISA/wire ID를 바꾸지 않기 위해 `OPS`에는 추가하지 않고, `IR_OPS`에는 `pure`/`int32Closed` 메타데이터와 함께 수록한다. `INSTANCEOF`/`GET_KEYS`/`NEW_TARGET`은 `V2-7a`에서 표면에서 제거했다.
2. **`js-ast/` — 위생적 코드 생성**:
   - `JsExpr`/`JsStmt`는 `kind` 태그드 유니온이며, `global`을 제외한 모든 식별자는 `SymId` 아레나에서 발급한다. 같은 시드는 같은 이름을, 다른 심볼은 절대 충돌하지 않는 이름을 만든다.
   - 프린터는 `precedence.ts`의 표만으로 괄호를 결정한다. `??`와 `||`/`&&`의 혼용, `**` 좌항 단항식, 우결합 연산, 음수 리터럴 멤버 접근을 명시적으로 처리한다.
   - 객체 리터럴의 `__proto__` 키는 계산된 프로퍼티(`["__proto__"]`)로 방출해 프로토타입 설정자와 데이터 프로퍼티를 구분한다. `undefined`는 `void 0`, `-0`/`NaN`/`Infinity`/`BigInt`는 원형을 보존한다.
   - `RuntimeBuildContext`는 `freshSym`, `captureIntrinsic`(경로당 1회 캡처), `useHelper`(의존성 위상 정렬·1회 방출), `subSeed`를 제공한다. `readConst`/`emitInt32Binary` 인터셉터는 모든 핸들러·병합 팔·슈퍼오퍼가 공유하는 유일한 상수/Int32 생성 경로다.
3. **`ir/oracle.ts` — Canonical ModuleIR 오라클**:
   - 물리 opcode 역변환·실링·카오스·파이버·per-call LUT 없이 `ModuleIR`의 블록을 직접 실행한다. `runtime/coerce.ts`와 `runtime/values.ts`를 재사용해 연산자·전역·클래스·arguments 의미를 네이티브와 맞춘다.
   - `lower → compile → runVm`(레거시)과 `lower → oracle`의 출력·예외 타입/메시지·`await`/`finally` 순서를 기존 코퍼스에서 차분 비교한다. 프로덕션 경로가 아니라 프론트엔드·그래프 변환의 디버깅 기준선이다.
   - `AWAIT`는 호스트 제너레이터로 정지·재개하며, 거부된 Promise는 정지 지점에 `throw`로 주입해 `catch`/`finally`가 같은 순서로 동작한다. `MESH_JUMP`·`END_FINALLY`는 오라클 범위 밖으로 명시적으로 거부한다.
4. **적용 규칙**:
   - 새 런타임 핸들러는 문자열을 직접 조립하지 않는다. 상수는 `ctx.readConst`, Int32 이항 연산은 `ctx.emitInt32Binary`를 통과한다.
   - 프레임 배열(`fs`)을 파괴적으로 비우는 코드는 `pipeline/lifecycle.ts`만 생성한다. 플러그인은 단일 프레임 정리 문장만 반환한다(`V2-3`).

### 4.19 v2 단일 `ModuleIR` selective와 그래프 파티션 (`V2-2`)

> **상태**: 구현 완료(2026-12-04). 결정 근거는 [ADR-0009](./adr/0009-v2-architecture-and-migration.md) `D40`·`D42`·`D43`이다.

1. **단일 파싱·단일 lowering (`frontend/selector.ts`, `ir/lower/`)**:
   - `"use vmify"` 타깃은 `start`/`end`/`capturedOuter`만 선택하고, 더 이상 `standaloneSource`를 만들거나 타깃마다 다시 파싱하지 않는다. `parseSync`/`analyzeScopes`는 원본 파일에 1회만 수행한다.
   - `LowerOptions.targetStarts`가 주어지면 타깃 함수와 그 안에 중첩된 함수만 하나의 `ModuleBuilder`에 배치한다. 함수 id는 0(도달 불가한 placeholder) + 타깃 forest 순으로 연속이고, `ModuleIR.entries`가 각 타깃의 `fnId`를 노출한다.
   - 타깃 forest 바깥 바인딩은 `outerBindings`로 분류해 `LOAD_GLOBAL`/`STORE_GLOBAL`/`TYPEOF_GLOBAL`로 내린다. 호스트 스텁의 라이브 `env` 브릿지가 이를 가로채며, 쓰기는 strict `env` store로 처리해 outer `const` 위반이 런타임 `TypeError`가 된다.
   - 각 타깃은 자신의 이름 바인딩을 프레임 로컬 셀로 초기화한다. 재귀 호출은 `CALL_DIRECT`로 남고, 값으로 읽을 때는 같은 셀에서 읽어 프레임 안 `f === f`를 보존한다.
   - selective script 입력도 타깃은 module 시맨틱으로 낮춘다(기존 standalone 래퍼 파싱과 동일). full 모드의 script 거부는 유지한다.
2. **`PreparedModule` v3 (`prepared.ts`)**:
   - `schemaVersion: 3`. `module` 하나에 full/selective 모두의 lowered IR을 담고, `targets[].entryFnId`가 스텁과 엔트리를 연결한다. `mergeSelectivePrograms`·`relocateFunctionIds`·`__vmify_factory`는 삭제됐다.
   - selective 스텁은 런타임 엔트리를 직접 호출한다(`runtime(entryFnId, args, this[, env])`). 외부 캡처가 없는 기명 함수 표현식은 팩토리를 거치지 않는다.
   - 타깃/중첩 함수 id가 처음부터 고유하므로 **selective에서도 `dynamicSuperops`가 정상 활성화**된다.
3. **그래프 파티션 (`graph/`)**:
   - `MeshModuleGraph`/`RegionNode`/`MeshEdge` 계약을 추가하고, 어셈블리 이전에 블록을 리전으로 나눈다. `RegionNode.blocks`는 노드 로컬 0..n-1 id를 쓴다.
   - `fixedSlots`는 오직 `IR_OPS[*].contiguousWindow`에서 산출한다. 빈 윈도우도 base 슬롯을 예약해 레거시 `collectFixedSlots`와 동일한 집합을 만든다. `slotLayout`은 `fixedSlots`를 항등 매핑한다.
   - `MeshEdge`는 서로 다른 노드 사이 전이만 기록하며 결정론적 순서를 유지한다. 경계 연산 납치와 `targetPc` 채우기는 `V2-4`의 `chaos-canopy`가 담당한다.
   - `RegionNode.sourceBlockIds`가 노드 로컬 블록 인덱스 → 원본 함수 블록 id를 보존한다. 어셈블러가 terminator의 원본 타깃을 노드 로컬 타깃으로 바꾸는 데 쓴다.
4. **selective 후속 수정(`V2-3a`에서 발견)**:
   - 타깃의 own-name 셀은 그 타깃의 서브트리 안에서만 유효하다. 형제 타깃을 참조할 때는 셀을 캡처하지 않고 `CALL_DIRECT` 또는 라이브 `env` 브리지로 해석한다. 이전에는 형제 참조가 초기화되지 않은 셀을 읽어 런타임 `TypeError`가 났다.
   - 함수 본문의 지시문 프롤로그(`"use vmify";` 등)는 lowering에서 건너뛴다. 더 이상 상수 풀에 `"use vmify"` 문자열이 남지 않는다.

### 4.20 v2 파이프라인 코어와 register 컴파일러 (`V2-3a`)

> **상태**: 구현 완료(2026-12-04). 결정 근거는 [ADR-0009](./adr/0009-v2-architecture-and-migration.md) `D40`·`D42`·`D43`이다. JsAst 이미터와 `fast` 개통은 `V2-3b`다.

1. **`pipeline/types.ts`**: `FrameAbi`(`slots`/`cells`/`env`), `VmArchitecturePlugin`, `FeaturePlugin`, `RuntimeHooks`, `BundleArtifact`, `CompiledNode`를 정의한다. 이미터 멤버(`serializePayload`/`emitPayloadReader`/`emitDispatcher`)는 `V2-3b` 전까지 optional이며, 더미 구현을 두지 않는다.
2. **`pipeline/lifecycle.ts`**: 프레임 수명주기의 단일 정본이다.
   - `buildFrameEnter`/`buildFrameRelease`는 플러그인 훅을 플러그인 순서로 이어 붙인다. 플러그인은 단일 `frameSym` 정리 문장만 반환한다.
   - `buildReleaseFunction`은 `release(frame)` 함수를 만들고, `buildReleaseFrames`는 `fs.length > 0` 루프에서 `release(top)` → `fs.pop()`을 정확히 한 번씩 수행한다. `fs`를 파괴적으로 비우는 코드는 이곳에만 존재한다(`V2-0` 계약).
3. **`pipeline/runner.ts`**: `requires`(하드 의존)와 `runAfter`(활성 플러그인 사이의 소프트 순서)로 위상 정렬하고, 준비 집합을 id 사전순으로 소진해 결정론을 보장한다. 중복 id·누락 의존·사이클은 즉시 오류다. `composeReadConst`/`composeInt32Binary`는 나중에 등록된 플러그인을 가장 바깥에 둔다.
4. **`arch/register/spec.ts`**: 정적 슈퍼오퍼 7종의 id·opcode 이름을 단일 테이블(`STATIC_SUPEROP_META`)로 모으고, 동적 슈퍼오퍼 범위(`128..135`)와 `registerDefinitionOf`/`registerInstructionSize`를 노출한다.
5. **`arch/register/peephole.ts`**: 정적 퓨전과 핫 블록 동적 마이닝을 한 번의 스캔으로 확정해 블록당 단일 `MatchedSpan[]`을 만든다.
   - 정적 규칙: `JLT`/`JGT`/`JSEQ`/`JBITNZ`(분기 말미), `ADD_JMP`, `XOR_USHR`, `ROTL`. `ROTL`은 두 시프트 상수가 모두 존재하고 `k1 + k2 === 32`일 때만 성립한다. `JBITNZ`는 상수 0이 확인될 때만 성립한다.
   - 동적 윈도우(길이 2~3)는 `isHotLoop === true`인 블록에서, 정적 스팬과 말미 예약 구간을 제외한 빈 구간에만 마이닝한다. 따라서 정적 퓨전을 가리는 동적 사이트가 할당되지 않는다.
   - 동적 슈퍼오퍼 id는 모듈 전체 빈도와 시드로 정렬해 최대 8개만 할당한다. 같은 시드는 같은 스팬·스펙을 만든다.
   - 슬롯 읽기 수는 `IrOpSpec.readSlotsOf`/`readTerminatorSlots`에서만 계산한다(`countBlockReads`).
6. **`arch/register/emit.ts`**: `IrOp` → 워드 인코딩의 단일 스위치다. v2 register 컴파일러가 이 함수를 쓴다.
   - `default`는 `satisfies never`로 막아 새 `IrOp` 추가 시 컴파일 오류가 나게 한다. 죽은 IR 3종(`INSTANCEOF`/`GET_KEYS`/`NEW_TARGET`)은 `V2-7a`에서 표면에서 제거했다.
7. **`arch/register/compiler.ts`**: `MeshModuleGraph`를 함수별 노드 뷰로 정규화한 뒤, 노드마다 `Assembler`로 어셈블한다.
   - `RegionNode.sourceBlockIds`로 원본 블록 id를 복원하고, 노드 밖으로 나가는 `JMP`는 `MESH_JUMP`, 조건/`AWAIT`/`END_FINALLY`는 노드 로컬 브릿지 블록으로 바꾼다. 예외 엔트리는 노드별 연속 구간으로 다시 나누고, 다른 노드의 catch는 `catchNode`로 기록한다.
   - 퓨전 스팬은 **정규화된** 블록(로컬 타깃)에서 계산한다. 스팬이 원본 타깃을 들고 있으면 로컬 라벨과 어긋나기 때문이다.
   - 기본 단일 노드는 `VmFunction.nodes` 없이 방출한다. 다중 노드는 `MESH_JUMP`와 `VmFunction.nodes`를 그대로 방출하고, `V2-4b`의 `π` 단일 노드는 permutation을 실을 `nodes[0]`을 함께 방출한다. 모두 `runVm`이 실행할 수 있다.
8. **`arch/register/validator.ts`**: 프로그램 전체는 `isa/validate.ts`에 위임하고, 노드 단위로는 opcode/피연산자 폭·슬롯·상수·분기 경계를 디코드해 검사한다. `MESH_JUMP`의 타깃은 다른 노드 소유이므로 프로그램 검증 단계에서만 확인한다.
9. **레거시 경계**: `backends/superops.ts`의 절차적 정적 매처와 `backends/dynamic-superops.ts`의 folding은 `V2-6`까지 남는다. `V2-3a`는 데이터 정본(테이블·슬롯 읽기)과 새 경로의 단일 매처를 확보했고, 레거시 emitter를 새 컴파일러로 교체하는 일은 `V2-3b`·`V2-6` 몫이다.

### 4.21 v2 JsAst register 런타임 이미터 (`V2-3b-1`)

> **상태**: 구현 완료(2026-12-04, `V2-4a` 네이티브 arm·훅, `V2-4b` mesh·slot permutation, `V2-4c` ISA permutation·key blinding·packed, `V2-4d-1` chaos, `V2-4d-2` integrity/seal/pool). MBA·per-call·fiber는 `V2-5`다.

1. **`arch/register/emitter.ts`**: `VmProgram` 하나를 자립 실행 IIFE로 방출한다.
   - 함수 테이블(`Uint16Array` 코드, 상수 풀, 슬롯/파라미터 수, 캡처 슬롯, 블록/핸들러, async/arrow 플래그)을 JsAst 리터럴로 만든다.
   - `_mf`는 프레임을 만들고, `_dr`는 `try`/`for(;;)`/`switch` 디스패처다. `RET`는 프레임을 pop하고 호출자 프레임으로 복귀하며, 예외는 `_bi`/`_ha`로 가장 안쪽 핸들러를 찾아 `pc`를 되돌린다.
   - async는 `_sa`(Promise + capability), `_sr`(settle), `_ra`(resume)로 처리한다. `_dr`의 `pt` 인자가 재개 시 던져야 할 값을 나른다.
   - `_cc` 클로저 래퍼는 `new.target` 대신 `this instanceof f`로 생성자 호출을 거부한다(단일 노드 런타임 한정).
2. **`codec/runtime-helpers.ts`**: `_T`(TDZ), `_M`/`_gm`/`_cc`(클로저), `_ca`/`_cp`/`_ar`/`_or`(arguments/spread/rest), `_tp`/`_tn`/`_sn`(ToPrimitive/ToNumeric), `_lg`/`_sg`/`_tg`(전역/`env`), `_bi`/`_ha`(핸들러 탐색), `_Cls`/`_ic`/`_sb`(클래스)를 JsAst로 만든다. 문자열 연결 대신 `JsStmt`/`JsExpr` 트리를 반환한다.
3. **`arch/register/arms.ts`**: `runtime/emit/cases.ts`의 87개 스칼라 arm 의미를 유지한 **네이티브 JsAst 테이블**이다. 문자열 파싱 브리지(`legacy-arms.ts`)는 `V2-4a`에서 삭제됐다. 모든 상수 접근은 `readConst(frame, index)`, `ADD_I32`/`SUB_I32`/`BIT_XOR`는 `emitInt32Binary`를 통과한다.
4. **지원 범위**: logical/physical opcode, 다중 노드(`MESH_JUMP`, `VmFunction.nodes`), slot permutation(`π_k`, `_mv`), 엔진별 ISA permutation, literal key blinding, packed function table, chaos canopy(`CHAOS_JUMP`, `_ch`), `INV-C1` digest/seal과 LRU node pool, full-mode `env`, async, class, closure, 예외, arguments/rest/spread, dynamic superop을 지원한다. 다음은 `V2-5`다.
   - 병합 핸들러, handler MBA, per-call LUT, fiber/async hop
   - selective의 strict `env` 상수 쓰기(`Assignment to constant variable`)는 `V2-3b-2`의 `envBridge` 경로가 담당한다.
5. **결정론**: 심볼 아레나는 시드 0으로 고정되고, 함수/케이스/헬퍼 순서는 프로그램 순서를 따른다. 같은 프로그램은 같은 소스를 만든다. 출력은 `eval`/`new Function`을 포함하지 않는다.
6. **검증**: 31개 차분 픽스처(스칼라·분기·루프·클로저·클래스·상속·async·rest/spread·switch·labeled continue·bigint)가 `runVm`과 `ir/oracle`에 대해 같은 `out`을 낸다. 출력은 `oxc-parser`로 재파싱해 오류 0건을 확인한다.

### 4.22 `fast` v2 end-to-end (`V2-3b-2`)

> **상태**: 구현 완료(2026-12-04, `V2-4d-3`에서 `balanced`, `V2-5d`에서 `hardened` 컷오버). 세 프리셋 모두 v2 그래프 → register 컴파일러 → JsAst 이미터 경로를 쓴다. `fast` packed만 v1 코덱을 유지한다.

1. **`pipeline/presets.ts`**: 빌드 방식만 결정하는 선언형 레시피다. `mesh/profile.ts`가 기능을 정하고 이 표가 파이프라인을 정한다.
   - `fast` 레시피: `nodeCount: 1`, 정적 `fuse: true`, `dynamicSuperops: false`. 병합 핸들러·MBA·seal·chaos는 `mesh/profile.ts`가 `fast`에서 이미 꺼 두므로 레시피가 다시 선언하지 않는다.
   - `v2PipelineRecipe(preset, packaging)`는 `fast` + `literal`, `balanced`/`hardened` + `literal|packed`에서 레시피를 돌려준다.
   - `PIPELINE_VERSION`은 컷오버 롤백 스위치다. `1`이면 모든 요청이 v1 경로로 돌아간다.
   - `fast`의 `nodeCount` 옵션은 범위 검사만 하고 레시피가 항상 1을 쓴다. 공개 동작을 바꾸지 않기 위한 호환 처리다.
2. **`prepared.ts` 배선**
   - `compileForPreset`은 레시피가 있으면 `partitionModule` → `compileRegisterModule`을 쓰고, 없으면 기존 `compileModule`/`compileMeshModule`을 쓴다. 결과에 `pipelineVersion`을 함께 돌려준다.
   - `emitRuntime`은 `pipelineVersion === 'v2'`이면 `emitRegisterRuntime`으로 위임한다. seal/pack/remap/per-call/fiber/chaos는 이 경로에서 실행되지 않는다.
   - `metadata.pipelineVersion`은 실제로 사용한 파이프라인(`'legacy'` 또는 `'v2'`)을 기록한다. selective 대상이 없어 런타임을 만들지 않아도 요청 기준으로 기록한다.
3. **selective `envBridge`**: `synthesizeFromIR`이 `capturedOuter.length > 0`일 때 `emitRegisterRuntime({ envBridge: true })`를 전달한다. `buildGlobalHelpers`는 이 모드에서 `Reflect.set(env, …)` 실패를 항상 `TypeError("Assignment to constant variable.")`로 바꾼다(레거시 `envBridge`와 동일).
4. **프렐류드 tree-shaking**: 이미터는 선택된 arm과 dispatcher catch 경로가 실제로 이름으로 참조한 헬퍼 그룹만 출력한다. 이름 해석은 계속 전체 `helperMap`을 쓰므로 심볼 번호가 밀리지 않고, 사용하지 않는 그룹(TDZ·클로저·인자·숫자·전역·클래스)은 바이트에서 빠진다. 핸들러 탐색(`_bi`/`_ha`)은 예외 되던지기 경로 때문에 항상 포함한다.
5. **출력 기준선**: v2 `fast` literal은 v1 바이트와 무관하다. 크기 예산(min+gzip `fast` ≤ 5 KiB)과 실행 결정론으로 판정하고, v1 `packed` 해시만 그대로 고정한다.
6. **검증**: `register-emitter`의 31개 차분 픽스처에 9개 `obfuscate(fast)` full-mode end-to-end 픽스처를 더했다. selective `fast`는 `selective`, `env-bridge`, `preset-mesh`, `prepared`, `obfuscate` G-1 체크섬, `size-gate`가 함께 검증한다.

### 4.23 네이티브 arm·런타임 훅·동적 슈퍼오퍼 (`V2-4a`)

> **상태**: 구현 완료(2026-12-04). `fast`는 그대로 두고, 단일 노드에서 v2 런타임 훅과 동적 슈퍼오퍼를 사용할 수 있게 됐다. mesh·slot permutation·ISA permutation·key blinding·packed·chaos·integrity는 각 후속 단계다.

1. **`arch/register/arms.ts`**: 87개 스칼라 arm을 JsAst로 직접 만든다.
   - 상수는 `readConst(frame, index)`만 통과하고, `ADD_I32`/`SUB_I32`/`BIT_XOR`는 `emitInt32Binary`만 통과한다(`D41`).
   - async/closure/class처럼 feature에 따라 달라지는 arm은 같은 `RuntimeFeatures`를 읽는다.
   - `RET`는 프레임 release 훅을 코어 lifecycle에서 정확히 한 번 호출한 뒤 pop한다. 예외 unwind도 같은 release를 거친다.
2. **`pipeline/register.ts`**: v2 레시피 실행을 `transformGraph` → register 컴파일 → `transformArtifact` → 런타임 훅 수집으로 고정한다.
   - `dynamicSuperopsPlugin()`은 그래프 metadata로 슈퍼오퍼 마이닝을 켠다. 레시피의 `dynamicSuperops`도 같은 스위치다.
   - `V2-4a`의 artifact 단계는 hook·metadata만 허용한다. 노드 payload를 바꾸는 플러그인은 `V2-4c` 전까지 오류다. 조용히 버리는 경로를 만들지 않기 위해서다.
3. **`arch/register/emitter.ts` 훅 배선**
   - `wrapConstRead`/`wrapInt32Binary`는 파이프라인 순서대로 합성된다.
   - `extraFrameProperties`는 `_mf`가 만드는 프레임 리터럴에, `onFrameEnter`는 프레임 생성 직후에 붙는다.
   - `onFrameRelease`는 코어가 만든 단일 release 함수로 모아 RET와 unwind에서 호출한다.
   - `emitTopLevelInit`과 `transformProgramAst`는 최상위 IIFE 문장에 적용되고, `RuntimeBuildContext.topStatements()`도 함께 출력된다.
4. **동적 슈퍼오퍼**: 사용된 spec마다 하나의 inlined arm을 만든다. temp 단계는 핸들러 지역 심볼로 접히고, operand 단계는 슬롯을 읽고 쓴 뒤 `pc`를 `1 + operands.length`만큼 전진시킨다. `ADD_I32`/`SUB_I32`/`BIT_XOR` 단계도 Int32 인터셉터를 통과한다.
5. **경계**: `V2-4a` 단일 노드, `V2-4b` mesh·slot permutation, `V2-4c` ISA permutation·key blinding·packed, `V2-4d-1` chaos 순으로 확장했다. `balanced`/`hardened` 공개 컷오버는 `V2-4d-3`이다.
6. **검증**: `register-native`가 동적 슈퍼오퍼 차분과 훅 카운터(상수·Int32·프레임 enter/release·top-level init)를 검사한다. 기존 `register-emitter` 31개 차분 + 9개 `fast` end-to-end, `differential`, `pipeline`, `size-gate`가 회귀를 막는다.

### 4.24 mesh 디스패처·slot permutation (`V2-4b`)

> **상태**: 구현 완료(2026-12-04). 다중 노드와 `π_k`를 내부 옵션과 `balanced` 공개 레시피 모두에서 사용한다. ISA permutation·packed는 `V2-4c`에서 추가됐다.

1. **그래프 레이아웃 정본**: `graph/partition.ts`가 노드마다 `slotLayout`을 만들고, 시드는 `layout:<fnId>:<nodeId>`다. v2 컴파일러는 이 배열을 `π_k`로 사용한다. 같은 함수라도 노드마다 레이아웃이 다를 수 있으므로 전이 시 `_mv`가 필요하다.
2. **`arch/register/compiler.ts`**: `slotPermutation`이 켜지면 `permuteCode(code, π_k, superops)`를 적용하고 `VmNodeCode.permutation`에 기록한다.
   - 핸들러 `catchSlot`은 catch가 사는 노드의 `π`로 다시 매핑한다.
   - `π`가 켜진 단일 노드도 `VmFunction.nodes`를 방출한다. 프레임 초기화가 `nodes[0].y`를 읽어야 하기 때문이다.
3. **`codec/runtime-helpers.ts`**
   - `_mv(s, a, b, n)`는 이전 노드 `π`의 값 배열을 다음 노드 `π` 위치로 옮긴다.
   - `_bi`/`_ha`는 mesh 모드에서 `fn.n[nd].b`/`.h`를 읽고, 단일 노드 모드에서는 기존 `fn.b`/`.h`를 유지한다.
4. **`arch/register/emitter.ts`**
   - mesh 함수는 top-level `c/k` 대신 `n:[{c,k,y,b,h}]`를 방출하고, 핸들러 배열에 `catchNode`를 5번째 원소로 넣는다.
   - `_mf`는 진입 노드의 `y`를 기준으로 인자/캡처 슬롯을 설치하고 프레임에 `nd: 0`을 둔다.
   - `MESH_JUMP`는 대상 노드의 `c/k`로 커서를 바꾸고, 필요하면 `_mv`로 슬롯을 재매핑한 뒤 `pc`를 옮긴다.
   - 예외 unwind가 다른 노드의 catch로 가면 전환·재매핑 후 그 노드의 `catchSlot`에 예외를 기록한다.
   - `onNodeBeforeSwitch`/`onNodeAfterSwitch` 훅은 전환 전후에 실행된다.
5. **경계**: `nodeCount`/`slotPermutation`은 러너 옵션이고, `balanced` 공개 레시피가 이를 켠다. `fast` 레시피는 nodeCount 1, π off를 유지한다.
6. **검증**: `register-mesh`가 nodeCount 3 + π ON + dynamic superop으로 루프·try/catch·finally·클로저·클래스 차분을 수행한다. 노드별 permutation·`MESH_JUMP` 사용, cross-node catch의 `_mv` 재매핑, 노드 전환 훅, 시드 결정론도 함께 검사한다.

### 4.25 ISA permutation·key blinding·packed (`V2-4c`)

> **상태**: 구현 완료(2026-12-04). 내부 옵션으로 엔진별 물리 opcode, literal key blinding, packed 함수 테이블을 사용할 수 있다. 공개 `balanced`/`hardened` 컷오버는 `V2-4d`다.

1. **엔진 배정과 물리 opcode**: `compileRegisterModule({ engines: true })`가 `RegionNode.engineVariant`를 `VmNodeCode.engine`에 기록한다. `remapForEmission`은 `analyzeProgram` → `buildEngineMaps` → `remapProgramOpcodes` 순서로 logical 코드를 엔진별 `enc`로 바꾼다.
2. **이미터 엔진 디스패치**
   - `analysis.engineOpcodes`의 logical opcode 집합을 엔진별로 유지하고, case 라벨은 `maps[engine].enc[logical]`이다.
   - 프레임은 `en`을 들고, `_mf`가 진입 노드의 `e`로 초기화하며 `MESH_JUMP`가 대상 노드의 `e`로 갱신한다. 디스패처는 `switch (f.en)` 안에서 엔진별 `switch (code[pc])`를 돈다.
   - arm 순서는 `deriveSubSeed(seed, 'arm-order:<engine>')`로 섞어 물리 id 분포가 고정 패턴이 되지 않게 한다.
3. **literal key blinding**: 문자열 상수는 `buildBlindedStringTable`의 마스크로 `_bs(base64, mask)`로 방출한다. `_bs`는 v1 literal 디코더와 같은 UTF-16/WTF-8 해석을 쓴다.
4. **packed**: 이미터가 `PackedProgram`을 받으면 v1과 같은 `_u(payload, key)` 디코더를 codec 경계에서 방출하고 `_P`를 그 결과로 만든다. 함수/노드/`π`/핸들러/엔진 플래그는 wire v5 그대로이며, dynamic superop spec은 wire에 싣지 않고 컴파일 결과에서 유지한다.
5. **경계**: `V2-4c` 시점에는 공개 레시피가 `fast` literal만 v2였다. `V2-4d-3`에서 `balanced` literal/packed 컷오버가 완료됐다.
6. **검증**: `register-isa`가 논리 VM·물리 VM·방출 런타임을 비교하고, literal blinded와 packed를 루프·클로저·클래스·문자열/예외 코퍼스에서 차분한다. 평문 미노출, 물리 opcode 변경, 시드 결정론도 검사한다.

### 4.26 chaos canopy (`V2-4d-1`)

> **상태**: 구현 완료(2026-12-04). 내부 파이프라인에서 v2 mesh에 chaos를 켤 수 있다. 공개 `balanced` 컷오버와 seal/integrity/pool은 후속 단계다.

1. **`pipeline/plugins/chaos.ts`**: `transformArtifact`에서 `planChaosEdges` → `applyChaosPatches`를 수행하는 `FeaturePlugin`이다.
   - 함수별로 `MESH_JUMP` 사이트를 모아 hop을 계획하고, 성공한 경우에만 모든 사이트를 `CHAOS_JUMP`로 바꾼다. 실패하면 plain mesh 레이아웃을 유지한다.
   - chaos가 성립하면 비엔트리 노드의 `permutation`을 제거한다. 마지막 hop이 대상 노드의 슬롯 레이아웃을 이미 만들기 때문이다.
   - `BundleArtifact.program`으로 전체 `VmProgram`을 넘겨, 플러그인이 노드 테이블과 `fn.chaos`를 함께 갱신한다.
2. **`arch/register/arms.ts`**: `CHAOS_JUMP` 네이티브 arm.
   - `f.fn.x[edgeId]`의 hop을 순서대로 `_ch(engine, slots, ticket, salt, prog)`에 통과시키고, 최종 route의 상위 16비트로 대상 노드, 하위 16비트로 `pc`를 정한다.
   - 최종 슬롯 배열을 `f.sl`/`s`에 그대로 채택하고, 대상 노드의 `c/k`·엔진으로 커서를 바꾼다.
   - `onNodeBeforeSwitch`/`onNodeAfterSwitch` 훅은 전환 전후에 실행된다.
3. **`arch/register/emitter.ts`**: `emitChaosSupport`의 `_ch`와 엔진 프렐류드를 codec 경계에서 주입한다. `chaosPlans`는 엔진 4처럼 build plan이 필요한 경우에만 전달한다.
4. **경계**: 공개 레시피는 아직 chaos를 켜지 않는다. `fast`·`balanced` 공개 출력은 변하지 않는다.
5. **검증**: `register-chaos`가 loop·closure/class·string/try 코퍼스를 논리 VM·물리 VM·방출 런타임과 차분하고, braid/map-queue/combinator-spine을 각각 강제해 hop 엔진·결정론을 확인한다.

### 4.27 integrity·seal·node pool (`V2-4d-2`)

> **상태**: 구현 완료(2026-12-04). v2 이미터가 sealed mesh node와 `INV-C1` 검증, LRU node pool을 v1과 같은 wire/의미로 실행한다.

1. **seal 순서**: `prepared.ts`는 v2에서도 `sealProgramNodes` → `packProgram` → emit 순서를 지킨다. seal은 remap 이후 물리 코드에 적용되고, digest 체인은 ciphertext와 `π`/engine을 함께 해시한다.
2. **이미터 필드**: `nodeExpr`가 `d`(digest)와 `l`(sealed)를 방출한다. packed decoder는 `nodePool=true`로 이 플래그를 복원한다.
3. **프레임/노드 수명**
   - `_mf`는 integrity가 켜지면 `_V[id] === 0`일 때 `_vf(id)`를 호출하고, pool이 켜지면 `_na(id, 0)`으로 진입 노드를 unseal한다. 프레임은 `fid`를 갖는다.
   - `MESH_JUMP`/`CHAOS_JUMP`/cross-node catch는 새 노드를 `_na`로 얻고 이전 노드를 `_nr`로 놓는다.
   - `RET`는 현재 노드를 해제하고 호출자 노드를 `_ne`로 다시 pin한다. unwind도 프레임마다 `_nr`를 호출한다.
   - async resume은 `_ne`로 노드 코드를 재획득한 뒤 재개한다.
4. **raw helper namespace**: `_u`, `_bs`, `_ch`, `_V`, `_vf`, `_na`, `_nr`, `_ne` 같은 codec helper는 `_$` 접두사로 방출한다. JsAst 심볼 아레나가 생성하는 `_V` 같은 이름과 충돌하지 않게 하기 위해서다. `_P`는 alias로 연결한다.
5. **검증**: `register-hardening`이 sealed literal/packed, 반복 호출 pin 균형, cross-node catch의 pool 전이, passive/degrade tamper를 검사한다. `v2-hotfix` 계약은 `V2-6c`에서 emitted v2 경로로 옮겼다.

### 4.28 `balanced` 공개 컷오버 (`V2-4d-3`)

> **상태**: 구현 완료(2026-12-04). `balanced` literal/packed가 v2 파이프라인으로 이동했다. `hardened`는 `V2-5d`에서 v2로 이동했다.

1. **`pipeline/presets.ts`**: 레시피가 `nodeCount`·`slotPermutation`·`engines`·`chaos`를 함께 결정한다.
   - `fast`: nodeCount 1, π/engine/chaos off, literal만 v2.
   - `balanced`: 기본 nodeCount 3, π·engine·chaos·dynamic superop on, literal과 packed 모두 v2.
   - `hardened`: 기본 nodeCount 4, `balanced`와 같은 기능 + MBA·merged·async hop·fiber, literal과 packed 모두 v2 (`V2-5d`).
2. **`prepared.ts`**: `balanced` 요청의 `nodeCount`를 존중하고, recipe 기능과 profile override를 교집합으로 적용한다.
   - chaos가 켜져 있으면 `chaosCanopyPlugin`을 artifact 단계에 넣는다.
   - profile의 `seal/integrity/pi/engines`가 꺼지면 해당 빌드 기능도 함께 꺼진다.
3. **출력 기준선**: `fast` literal golden과 v1 `packed` golden은 그대로다. `balanced`는 v2 결정론·크기 예산·G-3 리포트로 판정하며, 기존 v1 바이트 고정은 폐기한다.
4. **검증**: `preset-mesh`가 `balanced/literal|packed` 코퍼스를 실행하고, `selective`가 balanced를 v2로 표시한다. `size-gate`, `obfuscate`, `prepared`, `v2-hotfix`, `register-*`가 회귀를 막는다. `bench:m4` 리포트를 재생성해 크기 상한을 확인한다.

### 4.29 handler 형태 강화 (`V2-5a`)

> **상태**: 구현 완료(2026-12-04). v2 이미터가 handler MBA, merged handler, Lv.2 synthesis를 옵션으로 지원한다. 공개 `hardened` 컷오버는 `V2-5d`다.

1. **옵션**: `RegisterEmitOptions`에 `handlerMba`, `mergedHandlers`, `runtimeSynthesis`를 추가한다. `prepared.ts`는 v2 경로에서 `profile.handlerMba`/`profile.mergedHandlers`/`profile.runtimeSynthesis`를 그대로 전달한다.
2. **handler MBA**: `ADD_I32`/`SUB_I32`/`BIT_XOR`의 canonical 식을 시드 기반 비-canonical 항등식으로 바꾼다.
   - 변형 선택은 `deriveSubSeed(seed, 'mba:<op>')`로 고정한다.
   - 비트 정확성을 위해 `typeof`·`|0` 가드를 유지하고, BigInt/`-0`/`NaN`/객체 coercion은 canonical 경로로 폴백한다.
   - 플러그인의 `wrapInt32Binary` 훅은 MBA가 적용된 식을 감싼다.
3. **merged handlers**: `selectMergeGroups`로 같은 operand signature의 cold op를 2~3개씩 묶고, 하나의 `case` 블록이 `c[pc]`를 한 번 읽어 연산자·`pc` 전진을 공유한다.
   - 대상은 엔진 0~2이며, `W,R,R`/`W,R`/`W,C`/`W` signature만 병합한다.
   - `CONST`/`LOAD_GLOBAL`/`TYPEOF_GLOBAL`은 `readConst` 훅을 거치므로 key blinding·per-call과 충돌하지 않는다.
   - 병합 그룹의 각 물리 case 라벨은 그대로 유일해야 한다.
4. **Lv.2 synthesis**: `runtimeSynthesis: true`이고 `ADD_I32`/`SUB_I32`/`BIT_XOR` 중 하나가 사용되면 `emitSynthesisSupport`의 마스킹된 `new Function` 소스를 v2 프렐류드에 넣는다.
   - synthesis가 켜진 세 op는 합성 함수 호출을 우선하고, 나머지는 MBA/canonical 식을 쓴다.
   - 호스트가 `Function`을 차단하면 정적 식으로 폴백하고 `synthesisMode()`가 `fallback-static`을 돌려준다.
   - 기본값은 off이며, off 경로는 `eval`/`new Function`/`debugger`를 방출하지 않는다.
5. **경계**: 세 옵션은 모두 기본 off다. `fast`/`balanced` 프로필은 켜지 않으므로 기존 v2 출력은 변하지 않는다. 바이트코드·wire·ISA는 바뀌지 않는다.
6. **검증**: `register-shapes`가 MBA 변형의 edge/coercion/BigInt 패리티, merged 그룹의 실행·라벨 유일성·결정론, synthesis의 `new Function` 1회·차단 폴백·정적 경로 CSP를 검사한다.

### 4.30 boundary entanglement (`V2-5b`)

> **상태**: 구현 완료(2026-12-04). v2 파이프라인이 pass A/B 재컴파일로 cold-boundary `Int32` op를 engine 4 `prog`에 옮긴다. 공개 `hardened` 컷오버는 `V2-5d`다.

1. **후보 탐색**: `pipeline/entangle.ts`의 `findCompiledEntangleCandidates`가 컴파일된 노드 코드와 그래프를 함께 본다.
   - cold(`loopDepth === 0`, `!isHotLoop`)이고 try 범위 밖이며, 원본 블록 종료가 다른 노드로 향하는 `JMP`/`MESH_JUMP`인 블록만 대상이다.
   - 블록 끝에서 최대 2개의 `ADD_I32`/`SUB_I32`/`BIT_XOR`를 고른다. 컴파일된 instruction이 plain Int32 arm과 일치하지 않으면(예: superop fusion) 후보에서 제외한다.
   - slot 값은 `π_k`가 적용되지 않은 그래프의 논리 op에서 읽는다. planner가 target `π_B`로 다시 매핑한다.
2. **pass A**: `chaosCanopyPlugin`이 `blockIds`(원본 블록 id)를 planner에 넘기고, 후보와 함께 chaos edge를 계획한다. 이때는 `attachHijacks`를 끄므로 op는 코드에 남는다. 플러그인은 `edgeKey`/`blockId`/`engines`/`hijacked`를 artifact metadata에 기록한다.
3. **재컴파일**: pass A assignment의 마지막 엔진이 4이고 후보가 있으면, 해당 원본 블록에서 후보 op를 제거한 그래프로 한 번 더 컴파일한다.
   - 블록 구조와 노드 배정은 유지하고 `ops`만 필터링한다.
   - pass B는 pass A의 `edgeKey → engines`를 `forcedEdgeEngines`로 재생하고 `attachHijacks: true`로 engine 4 `prog`에 hijacked ops를 싣는다.
4. **검증·폴백**: pass B assignment가 pass A와 같은 `edgeKey`/engine 시퀀스를 재현하고 `validateRegisterProgram`이 통과할 때만 pass B를 채택한다. 실패하면 pass A(엔트로피 없는 chaos)로 폴백한다.
5. **경계**: `hardened` 프로필의 `boundaryEntanglement`만 이 경로를 켠다. `balanced`/`fast`는 후보 탐색과 재컴파일을 하지 않는다.
6. **검증**: `register-entangle`이 cold cross-node `ADD_I32`를 engine 4 tail로 옮기고, 논리 VM·물리 VM·방출 런타임이 같은 값을 내며, 같은 seed에서 결정론적인지 검사한다.

### 4.31 런타임 수명주기 (`V2-5c`)

> **상태**: 구현 완료(2026-12-04). v2 이미터가 per-call LUT, async mesh hop, fiber slice를 옵션으로 지원한다. 공개 `hardened` 컷오버는 `V2-5d`다.

1. **per-call LUT (`perCall`)**
   - literal은 `_bs`가 decode 대신 `{z:1, m, b}` record를 돌려주고, packed decoder는 `perCall=true`로 같은 record를 보존한다.
   - frame은 `pk`/`pl`/`pn`/`ep`를 들고, `_ck(f, i)`가 노드별 LUT를 지연 생성한다.
   - `_mf`가 epoch에 frame을 등록하고, `RET`/unwind/async 취소가 `_xl(f)`로 LUT와 epoch 참조를 해제한다. `perCallStats()`는 종료 시 `refCount 0`·`activeLuts 0`을 확인하는 진단이다.
2. **async mesh hop (`asyncHops`)**
   - `AWAIT`가 `f.aw`를 세우고, `MESH_JUMP`/`CHAOS_JUMP`가 `ex.cap`·async frame·hop 예산·미방문 target 조건을 만족하면 `{k:2, r:{fs, f, hk:1, mc, cap}}`를 돌려준다.
   - `_sr`이 `hk`를 보면 `queueMicrotask` 또는 `Promise.resolve().then`으로 `_hr`을 예약하고, `_hr`이 같은 frame/node에서 dispatcher를 재개한다.
   - `allowPrelude`가 꺼져 있으면 첫 `await` 전에는 hop하지 않는다. `vn` bitmask로 노드 재방문 hop을 막는다.
3. **fiber slice (`fiber`)**
   - 디스패처가 명령마다 `fiberLeft`를 줄이고, `MESH_JUMP`/`CHAOS_JUMP`의 노드 전환 뒤 예산이 소진되면 `_fs(ex, budget - left)`를 호출한다.
   - async frame(`f.fn.a`)은 슬라이스하지 않고, 핸들러 범위 안이면 `_bi`/`_ha`로 건너뛴다.
   - `fiberStats()`는 마지막 실행의 `business`/`maintenance`/`decoy` step을 돌려준다.
4. **경계**: 세 옵션 모두 기본 off다. `fast`/`balanced` 프로필은 per-call·fiber·async hop을 켜지 않으며, `hardened`만 `V2-5d`에서 기본으로 켠다.
5. **검증**: `register-lifecycle`이 literal/packed per-call decode·epoch 해제·WTF-8, async hop 결과·기본 off, fiber 슬라이스·decoy 상한·기본 off를 검사한다.

### 4.32 `hardened` 공개 컷오버 (`V2-5d`)

> **상태**: 구현 완료(2026-12-04). `hardened` literal/packed가 v2 파이프라인으로 이동했고, `V2-5`가 종료됐다.

1. **`pipeline/presets.ts`**: `HARDENED_RECIPE`가 nodeCount 4, fuse, dynamic superops, `π`, engines, chaos를 켠다. `v2PipelineRecipe`는 `fast` literal을 제외한 모든 프리셋·패키징에 레시피를 돌려준다.
2. **profile 게이트**: `prepared.ts`는 `handlerMba`, `mergedHandlers`, `runtimeSynthesis`, `perCall`, `asyncHops`, `fiber`를 profile에서 그대로 전달한다. `hardened` 기본값은 MBA·merged·async hop·fiber ON, synthesis·per-call OFF다.
3. **출력 기준선**: `fast` literal golden은 그대로이고, packed는 `V2-6a`에서 v2 기준으로 재고정한다. `balanced`는 V2-4d-3 기준의 결정론·크기 예산을 유지하고, async 오류 정리 경로만 보강됐다. `hardened`는 v1 바이트 고정 대신 결정론·G-3 리포트로 판정한다.
4. **검증**: `async-contract`가 native/oracle/v2 emitted 3자 패리티로 `INV-T1~T4`를 통과한다. `preset-mesh`, `selective`, `prepared`, `obfuscate`, `v2-hotfix`, `register-*`, `size-gate`가 회귀를 막고, `bench:m4`가 hardened v2 지표를 재생성한다.

### 4.33 v2 단일 빌드 (`V2-6a`)

> **상태**: 구현 완료(2026-12-05). `fast` packed까지 v2 레시피를 쓰고, v1 롤백 스위치를 제거했다.

1. **`pipeline/presets.ts`**: `v2PipelineRecipe(preset)`이 `fast`/`balanced`/`hardened` 모두 레시피를 돌려준다. `PIPELINE_VERSION` 스위치는 삭제하고 `PipelineVersion` 타입만 `metadata` 호환으로 남긴다.
2. **`prepared.ts`**: `compileForPreset`과 `emitRuntime`에서 v1 분기를 제거했다. `metadata.pipelineVersion`은 항상 `'v2'`다.
3. **`runtime/codegen/`**: v2 이미터가 쓰는 support emitter(`blind`, `chaos`, `fiber`, `integrity`, `pool`, `percall`, `unpack`, `mba`, `merge`, `synthesis`, `chaos-arms`, `invertible`)를 `runtime/emit/`에서 분리했다. v1 전용 `runtime/emit/*`는 `V2-6c`에서 삭제한다.
4. **출력 기준선**: `fast` packed는 v1 바이트 golden을 폐기하고 v2 결정론 SHA-256과 min+gzip 예산으로 재고정한다. literal golden은 유지한다.
5. **검증**: `size-gate`가 packed golden·결정론·예산을 검사하고, `register-*`·`obfuscate`·`prepared`·`preset-mesh`·`selective` 배치가 v2 단일 경로를 검증한다.

### 4.34 bench v2 전환 (`V2-6b`)

> **상태**: 구현 완료(2026-12-05). bench가 `runVm` 대신 emitted v2 런타임과 opt-in counters를 쓴다.

1. **`packages/bench/src/preset-runtime.ts`**: `compilePresetProgram`이 `v2PipelineRecipe` + `runRegisterPipeline`으로 logical program을 만들고, `emitPresetBundle`이 prepared와 같은 remap/seal/pack/profile 게이트를 적용해 `emitRegisterRuntime`으로 방출한다.
2. **`preset-gate.ts`**: `measurePresetVm`이 emitted 번들을 인프로세스에서 실행하고 `counters`로 ns/op를 계산한다. 선택적 스텁 크기 캡은 v2 기준(18 KB minified / 8 KB gzip)으로 재고정한다.
3. **`standalone.ts`**: 번들과 참조 체크섬 모두 emitted v2 런타임을 쓴다. `m33-seeds`는 IR oracle과 비교한다.
4. **`m4-gates.ts`**: fiber는 `fiberStats().slices`, async hop은 `hopStats()`, per-call은 `perCallStats()`로 계측한다. `synthesisMode()`는 그대로 쓴다.
5. **진단**: v2 이미터는 요청 시에만 `counters`를 방출하고 `entry.counters()`/`hopStats()`를 노출한다. `fiberStats()`는 `slices`를 포함한다.
6. **정리**: v1 ISA 스파이크(`spike-dispatcher`)를 폐기하고 `bench:m33`·`bench:preset`·`bench:m4`를 v2로 재통과시킨다.

### 4.35 v1 삭제와 테스트 기준 전환 (`V2-6c`)

> **상태**: 구현 완료(2026-12-05). v1 컴파일러·이미터·해석기를 삭제하고 `runOracle`/emitted v2를 유일한 실행 기준으로 삼는다.

1. **삭제 범위**: `backends/*`, `runtime/emit.ts`와 v1 전용 `runtime/emit/{cases,frame,prelude,serialize,superops,transition}.ts`, `runtime/vm.ts`, `runtime/fiber.ts`, `runtime/handlers.ts`를 삭제했다. `runtime/index.ts`는 `runtime/types.ts`를 공개하고 v1 VM/emit export를 제거한다.
2. **타입 이동**: `SeededPrng`는 `mutation/prng.ts`, `VmFunction`/`VmProgram` import는 `runtime/types.ts`로 옮겼다. v2 fiber 이미터는 `FIBER_RATIO_SCALE`을 로컬 상수로 인라인한다.
3. **테스트 기준**
   - 의미 차분(`lower`, `differential`, `async`, `callback`, `top-level-await`, `oracle`)은 native JS와 `runOracle`을 비교한다.
   - `register-*`, `pack`, `chaos-wire`, `v2-hotfix`, `key-blinding`은 v2 `runRegisterPipeline` 산출물과 emitted 런타임/oracle을 사용한다.
   - v1 전용 ISA·컴파일러·mesh·pool·fiber·per-call 테스트는 삭제하고, 해당 계약은 `register-*`·`preset-mesh`·`prepared`·`bench:m4`가 맡는다.
4. **경계 수정**: async sealed entry는 cleanup 경로가 프레임 참조를 잃지 않도록 프레임 지역 변수를 `try` 밖에 선언한다. `runOracle`은 regexp 리터럴을 평가할 때마다 새 인스턴스를 만들어 `lastIndex` 공유를 막는다.
5. **검증**: `npx tsc -b` clean, core 배치 전체 green, bench 21/21, `bench:m4` 재통과(`summary.ok = true`), v1 import 0.

### 4.36 capability 기반 entanglement와 dead IR 제거 (`V2-7a`)

> **상태**: 구현 완료(2026-12-05). 경계 납치가 엔진 capability를 따르고, 죽은 IR 3종을 표면에서 제거했다.

1. **capability 판정**: `mesh/chaos.ts`와 `pipeline/register.ts`는 마지막 홉 엔진이 `supportsEntanglement`를 제공하는지만 확인한다. `engine === 4` 하드코딩이 사라져 신규 카오스 엔진이 경계 납치에 자동 참여한다.
2. **dead IR 제거**: `INSTANCEOF`/`GET_KEYS`/`NEW_TARGET`을 `IrOp`·`IR_OP_META`·`readSlotsOf`/`writeSlotsOf`·`ir/oracle.ts`·`arch/register/emit.ts`에서 제거했다. lowering은 원래 이 op를 방출하지 않았고 ISA opcode도 없었다. `VOID`는 IR 전용으로 남긴다.
3. **불변식**: `IrOp` 75→72, §4.8 서로소 분할 94→91 (`83 + 1 + 7`). `default`의 `satisfies never`가 새 IR op 누락을 계속 컴파일 타임에 막는다.
4. **검증**: `archetypes`, `ir-spec`, `register-compiler`, `register-chaos`, `invertible-dag`, `register-mesh` 배치 green, `npx tsc -b` clean.

### 4.37 공유 런타임 마이크로 헬퍼 (`V2-7b`)

> **상태**: 구현 완료(2026-12-05). FNV-1a/Base64/XOR/문자열/카오스 fold가 `codec/runtime-helpers.ts`의 단일 빌더를 쓴다.

1. **단일 빌더**: `fnv1aMixExpr`/`emitFnv1aMixHelper`, `emitBase64DecodeLines`, `emitXorKeystreamLines`, `emitStringDecodeToLines`/`emitStringDecodeLines`, `emitChaosEdgeFoldLines`를 `codec/runtime-helpers.ts`에 둔다. `runtime/codegen/*`는 이 빌더만 호출한다.
2. **번들 단위 공유**: `integrity`·`nodePool`·`perCall`이 함께 쓰는 `_mx`는 이미터가 번들당 1회만 방출하고 각 feature는 `_mx` 참조를 받는다. `fast`는 이 셋을 쓰지 않으므로 `fast` literal/packed golden은 그대로다.
3. **인라인 예외**: 카오스 엔진 arm의 FNV fold는 생성된 핫 루프 본문 안에 있어 함수 호출로 빼지 않고 `fnv1aMixExpr` 식으로 인라인한다. `unpack`/`blind`는 상호 배타적이므로 base64/xor/str 빌더를 각자 전개하되 소스는 하나다.
4. **검증**: `pack`, `register-hardening`, `register-chaos`, `chaos-compile`, `chaos-wire`, `invertible-dag`, `v2-hotfix`, `preset-mesh`, `differential`, `size-gate` green. `bench:m4`에서 `balanced` min+gzip 8,597→8,560, `hardened` 11,868→11,830, `fast` 불변.

### 4.38 기능 플러그인 경계와 support 훅 (`V2-7c-1`)

> **상태**: 구현 완료(2026-12-05). 기존 플러그인을 `features/`로 옮기고, 프로그램 테이블 이전에 support 코드를 주입하는 훅을 열었다.

1. **`features/`**: `chaos-canopy`와 `dynamic-superops`를 `features/<name>/index.ts`로 옮겼다. `pipeline/plugins/chaos.ts`는 호환 re-export만 남기고, `pipeline/register.ts`는 `features/dynamic-superops`를 재수출한다.
2. **`RuntimeHooks.emitRuntimeSupport`**: 플러그인이 `JsStmt[]`를 반환하면 이미터가 함수 테이블(`P`) 선언 이전에 방출한다. `emitTopLevelInit`(테이블 이후)과 달리 support helper가 `P` 생성 전에 자리한다.
3. **불변**: 기존 플러그인의 `transformGraph`/`transformArtifact` 동작과 방출 바이트는 바뀌지 않는다.
4. **검증**: `register-emitter`(support 훅 위치 포함), `register-isa`, `register-hardening`, `register-chaos`, `register-mesh`, `register-native`, `pipeline` 84개 green, `npx tsc -b` clean.

### 4.39 fiber support의 JsAst 전환 (`V2-7c-2a`)

> **상태**: 구현 완료(2026-12-05). fiber 스케줄러가 raw 문자열에서 `RuntimeHelperDef`로 옮겨졌다.

1. **`buildFiberHelper`**: `codec/runtime-helpers.ts`가 `_fs`와 `_fb`/`_fq`/`_fk`를 JsAst로 만든다. `FIBER_RATIO_SCALE`도 이 모듈로 이동했다.
2. **헬퍼 맵**: 이미터의 `helperGroups`에 fiber 정책이 있을 때만 등록되고, `arms.ts`는 `env.helper('_fs')`로 참조한다. `neededHelpers` 트리셰이킹이 그대로 적용된다.
3. **정리**: `runtime/codegen/fiber.ts`를 삭제했다. fiber가 꺼진 번들은 헬퍼를 포함하지 않는다.
4. **검증**: `register-lifecycle`(business/decoy slices, off 기본값), `register-hardening`, `async-contract`, `register-emitter`, `preset-mesh`, `register-counters` 124개 green. `size-gate` 5개, `bench:m4` ok (`hardened` gzip 11,830→11,828).

### 4.40 runtime synthesis의 JsAst 전환 (`V2-7c-2b-1`)

> **상태**: 구현 완료(2026-12-05). synthesis support가 helper map으로 들어갔다.

1. **`buildSynthesisHelper`**: `_sy` IIFE가 `try/catch`로 `new Function`을 시도하고, 실패하면 같은 JsAst 식으로 만든 정적 화살표를 반환한다. 마스킹된 소스는 JsAst 프린터 출력에서 만들어 두 경로의 식이 일치한다.
2. **헬퍼 맵**: `synthesis`가 활성일 때만 `helperGroups`에 등록되고, `synthesisCallExpr`는 `helper('_sy')`를 쓴다. `runtime/codegen/synthesis.ts`는 `hasSynthesisTarget`/`SynthesisOptions`만 남겼다.
3. **불변**: synthesis는 opt-in이라 fast/balanced/hardened 기본 크기는 바뀌지 않는다.
4. **검증**: `register-shapes`(synthesized/fallback-static, seed·MBA 변형), `register-emitter`, `preset-mesh`, `pack` 105개 green. `size-gate` 5개, `bench:m4` ok.

### 4.41 literal key blinding의 JsAst 전환 (`V2-7c-2b-2`)

> **상태**: 구현 완료(2026-12-05). `_bs`가 helper map의 pre-table 단계로 들어갔다.

1. **`buildBlindHelper`**: base64 디코드, xorshift 마스크, UTF-16/WTF-8 디코드를 JsAst로 만든다. per-call 모드면 `{ z, m, b }` 레코드를 반환한다.
2. **pre-table helper**: `_bs`는 함수 테이블 초기화에서 호출되므로 `preTableHelpers`로 `P` 선언 이전에 방출한다. `helperMap`에는 등록해 `emitConst`가 `helper('_bs')`로 참조한다.
3. **버그 수정**: `V2-7b`의 공유 WTF-8 빌더가 3바이트 분기에서 첫 continuation 바이트를 12비트 위치에 놓던 순서 오류를 바로잡았다. packed/literal 모두 원래 순서로 복원됐다.
4. **검증**: `key-blinding` 11개, `register-emitter`/`preset-mesh`/`pack`/`obfuscate`/`prepared` 113개 green, `npx tsc -b` clean.

### 4.42 per-call LUT의 JsAst 전환 (`V2-7c-2b-3`)

> **상태**: 구현 완료(2026-12-05). `_PS`/`_EP`/`_ck`/`_xl`/`_rv`/`_km`이 helper map으로 들어갔다.

1. **`buildPerCallHelper`**: 카운터, epoch, LUT 디코더, release를 JsAst로 만든다. `_mx`는 per-call 헬퍼 안에 로컬로 두어 raw `_$mx`와의 심볼 결합을 피한다.
2. **호출 지점**: `mfBody`가 helper 맵을 먼저 쓰도록 `helper()` 정의를 `helperMap` 직후로 옮겼다. `arms.ts`의 `_xl`도 `env.helper('_xl')`로 바꿨다.
3. **불변**: bench의 per-call 지표는 `decodes 1,002`, `bytes 12,036`, `refCount 0`, `activeLuts 0`으로 동일하다.
4. **검증**: `register-lifecycle`, `v2-hotfix`, `register-hardening`, `pack`, `register-emitter`, `preset-mesh` 114개 green, `bench:m4` ok.

### 4.43 node pool의 JsAst 전환 (`V2-7c-2b-4`)

> **상태**: 구현 완료(2026-12-05). `_na`/`_nr`/`_ne`가 helper map으로 들어갔다.

1. **`buildNodePoolHelper`**: `Map` 내장 캡처, `_nu` unseal(카오스 fold + 코드 해시), `_np`/`_nv` LRU, `_na`/`_nr`/`_ne` 핀 관리를 JsAst로 만든다.
2. **`P` 전달**: 함수 테이블 심볼을 빌더에 넘겨 `_P[id].n`/`.x`를 직접 참조한다. raw `_P` alias와 raw `_mx` prelude도 더 이상 방출하지 않는다.
3. **정리**: `runtime/codegen/pool.ts`를 삭제하고 `arms.ts`/이미터의 `_na`/`_nr`/`_ne` 참조를 `helper`/`env.helper`로 바꿨다.
4. **검증**: `register-hardening`/`register-mesh`/`pack`/`preset-mesh`/`register-lifecycle` 75개 green.

### 4.44 integrity verifier의 JsAst 전환 (`V2-7c-2b-5`)

> **상태**: 구현 완료(2026-12-05). `_V`/`_vf`가 helper map으로 들어갔다.

1. **`buildIntegrityHelper`**: `_V` 캐시와 `_vf` 검증기를 JsAst로 만든다. 카오스 edge table fold와 노드별 engine/코드/permutation fold를 `passive`/`degrade`/`trap` 정책과 함께 방출한다.
2. **심볼**: `_V`/`_vf`를 `helper()`로 참조하고, raw `_P` alias와 `emitIntegritySupport`를 제거했다.
3. **정리**: `runtime/codegen/integrity.ts`를 삭제했다.
4. **검증**: `register-hardening`/`register-mesh`/`preset-mesh`/`pack`/`register-chaos` 72개 green.

### 4.45 chaos support의 플러그인 소유 (`V2-7c-2b-6`)

> **상태**: 구현 완료(2026-12-05). `_ch`와 엔진 arm은 `chaos-canopy` 플러그인이 소유한다.

1. **`emitRawRuntimeSupport`**: 성능 최적화된 엔진 arm 본문은 JsAst로 재작성하지 않고 플러그인의 raw support로 방출한다. 이미터는 이를 `P` 이전에 namespacing해 붙인다.
2. **플러그인**: `chaosCanopyPlugin.createRuntimeHooks`가 artifact의 chaos edge table에서 엔진 id를 모아 `emitChaosSupport`를 호출한다. `prepared`/`obfuscate` 경로는 `pipeline.hooks`로 이를 전달한다.
3. **fallback**: direct `emitRegisterRuntime` 호출은 hook이 없으므로 `features.hasChaos`일 때 이미터가 같은 support를 직접 방출한다.
4. **남은 예외**: 엔진 arm 본문은 hot-loop 최적화 코드라 raw로 유지한다. JsAst 재작성은 별도 엔진별 슬라이스다.
5. **검증**: `register-chaos`/`register-hardening`/`register-entangle`/`preset-mesh`/`prepared`/`register-mesh` 71개 green, `bench:m4` ok.

### 4.46 selective stub emitter의 JsAst 이동 (`V2-7c-3a`)

> **상태**: 구현 완료(2026-12-05). stub 생성이 `frontend/stub-emitter.ts`로 옮겨졌다.

1. **`buildStub`**: named function declaration, named function expression, rest-parameter arrow를 JsAst로 만든다. `env` 브리지는 `Object.defineProperties(Object.create(null), ...)`와 getter/setter arrow로 조립한다.
2. **JsAst 확장**: `JsFn.name`/`JsFn.rest`, `JsStmt.fn_decl`, `SymbolArena.reserve(name)`를 추가해 원본 식별자 이름을 위생적으로 고정한다.
3. **`prepared.ts`**: 로컬 `buildEnv`/`buildParams`/`buildStub`를 제거하고 `frontend/stub-emitter.ts`를 쓴다.
4. **검증**: `prepared`/`selective`/`env-bridge`/`obfuscate`/`preset-mesh`/`key-blinding` 85개 green.

### 4.47 프로그램 파생 뷰로의 정리 (`V2-7c-3b`)

> **상태**: 구현 완료(2026-12-05). `runtime/features.ts`를 삭제하고 `ProgramFeatures`로 통합했다.

1. **이동**: `RuntimeFeatures`/`detectRuntimeFeatures`를 `ProgramFeatures`/`analyzeProgramFeatures`로 이름을 바꿔 `runtime/analysis.ts`에 둔다.
2. **역할 축소**: helper 의존성은 이미터의 `neededHelpers`가 추적하므로, 이 값 객체는 프로그램이 실제로 포함한 구조(메쉬·카오스·sealed 노드·digest 등)만 나타낸다.
3. **검증**: `register-*`, `prepared`, `selective`, `env-bridge`, `obfuscate`, `pack`, `preset-mesh`, `v2-hotfix` 167개 green.

### 4.48 `V2-7c` 마감 기준선 (`V2-7c-4`)

> **상태**: 구현 완료(2026-12-05). fast golden은 불변이고 balanced/hardened G-4 기준선을 확정했다.

1. **fast**: literal/packed SHA-256 그대로. `size-gate` 5개 통과.
2. **G-4**: min+gzip `fast` 3,163 / `balanced` 8,564 / `hardened` 11,838. per-call `decodes 1,002`, `bytes 12,036`, `refCount 0`, `activeLuts 0`.
3. **남은 예외**: 카오스 엔진 arm 본문은 hot-loop 최적화 코드라 raw로 유지한다.
4. **검증**: `npx tsc -b` clean, 핵심 배치 167개, chaos 배치 71개, `size-gate` 5개, `bench:m4` `summary.ok = true`.

---

## 5. `VmBackend` 플러그인 인터페이스 계약

### 5.1 백엔드 ISA 정의와 구조 검증

백엔드 내부 ISA는 **한 곳에서 선언하고 나머지를 파생**한다(`packages/core/src/isa/spec.ts`). opcode id, 이름, operand 종류를 한 표에 적으면 `Op`, `Opcode` 유니온, 명령 크기, 검증기가 모두 그 표에서 생성된다. 손으로 유지하는 병렬 표를 없애는 것이 목적이다.

**operand 종류** — 같은 워드라도 의미가 다르므로 타입으로 구분한다:

| kind | 의미 |
| :--- | :--- |
| `W` | 핸들러가 쓰는 슬롯 번호 |
| `R` | 슬롯 번호이며, 핸들러가 그 **값**을 읽는다 |
| `RW` | 핸들러가 값을 읽고 갱신해 다시 쓰는 슬롯 번호 (`INC`/`DEC`, `XOR_USHR`, `ROTL`, `ADD_JMP`) |
| `N` | 슬롯 번호 자체(역참조하지 않음). `CALL.argStart`, `ARR_NEW.startSlot` |
| `C` | 상수 풀 인덱스 |
| `I` | 즉시값 |
| `T` | 분기 타깃(명령 시작 워드 오프셋) |

`R`과 `N`의 구분이 `LOAD_IDX`류 버그의 원인이다. 색인은 `R`(값을 읽어 인덱스로 사용)이고, `CALL`의 인자 시작점은 `N`(슬롯 범위의 시작 번호)이다.

**컴파일 타임 배타성**: 인터프리터의 `switch`는 `default`에서 `assertNever(op)`를 호출한다. `spec.ts`에 opcode를 추가하고 핸들러를 빠뜨리면 **빌드가 실패**한다. 런타임 비용은 0이다.

**구조 검증** (`validateProgram`, 개발·테스트 시 실행):
1. 명령 경계 — 모든 명령이 정확한 워드 경계에서 시작하고 코드가 명령 중간에서 끝나지 않는다.
2. kind별 범위 — `W`/`R`/`N` < `slotCount`, `C` < 상수 개수, `T`는 명령 시작점.
3. `CALL` — callee id 범위, `argStart + argCount ≤ slotCount`.
4. 낙하 금지 — 마지막 명령이 `JMP`/`RET`가 아니면 실행이 코드 끝을 넘어간다.
5. 확정 할당 — 모든 `R` 읽기(및 `CALL` 인자 슬롯)가 지배적 쓰기를 가진다. 진입 시 초기화 집합은 파라미터 슬롯이다.

이 검증은 실제로 `k-branch-fsm`의 루프 카운터 초기화 누락을 잡았다. 0으로 채워진 슬롯 배열 덕분에 조용히 동작하던 프로그램이었다.

---

모든 VM 백엔드(`RegisterBackend`, Phase 2.5 `StackBackend`, 추후 `WasmBackend`)는 아래 단일 인터페이스를 구현한다.

```ts
export type BackendParadigm = 'register' | 'stack' | 'wasm';

export interface NodeAssignment {
  nodeId: number;
  paradigm: BackendParadigm;
  variantSeed: number;
  functions: FunctionIR[];         // 이 노드에 배정된 블록들을 포함하는 함수 메타
  assignedBlocks: Map<number, Set<number>>; // fnId -> blockIds
  slotPermutation: number[];       // 논리 슬롯 -> 물리 슬롯 치환표
  superopsEnabled: boolean;
  mbaEnabled: boolean;
  decoyHandlerRatio: number;
}

/** `G-2.5` 노드 백엔드 선택 문맥. */
export interface NodeRewriteContext {
  readonly fnId: number;
  readonly nodeIndex: number;
  readonly archetype: number;
  readonly variantSeed: number;
  /** 리라이트 전 함수 전역 원본 블록 id. `localToGlobal`로 노드 블록을 매핑한다. */
  readonly hotBlocks: ReadonlySet<number>;
  /** 리라이트 전·π 적용 전 논리 슬롯 id별 총 읽기 횟수. */
  readonly slotReads: ReadonlyMap<number, number>;
}

export interface CompiledNodeArtifact {
  nodeId: number;
  paradigm: BackendParadigm;
  usedOpcodes: Set<number>;        // 노드별 Handler Tree-Shaking 입력
  rawBytecode: Uint8Array;         // 압축·암호화 전 직렬화 바이트코드
  blockOffsets: Map<string, number>; // `${fnId}:${blockId}` -> pc 오프셋
  handlerAstFragments: Record<number, string>; // 트리쉐이킹된 핸들러 JS 코드 조각
  staticDigestInput: Uint8Array;   // INV-C1용 불변 지문 입력 슬라이스
}

export interface VmBackend {
  readonly paradigm: BackendParadigm;

  /** 이 백엔드가 소유한 노드의 런타임 엔진 id (`G-2.5`). */
  engineId(archetype: number): number;

  /** false면 해당 노드를 RegisterBackend로 폴백한다 (`G-2.5`). */
  supports(module: ModuleIR, view: MeshNodeView, context: NodeRewriteContext): boolean;

  /** 노드 로컬 IR 리라이트. Register는 `view.fn`을 그대로 반환한다 (`G-2.5`). */
  rewriteNode(module: ModuleIR, view: MeshNodeView, context: NodeRewriteContext): FunctionIR;

  /** 배정된 블록에서 노드 전용 슈퍼오퍼레이터 후보를 탐색·융합한다. */
  mineSuperoperators(assignment: NodeAssignment): SuperopPlan;

  /** IR 블록을 노드 전용 ISA 바이트코드와 트리쉐이킹된 핸들러로 컴파일한다. */
  compileNode(
    module: ModuleIR,
    assignment: NodeAssignment,
    superops: SuperopPlan,
    prng: SeededPrng,
  ): CompiledNodeArtifact;
}
```

- **노드 단위 배선 (`D18`, Phase 3로 흡수)**: 내장 메쉬 경로(`compileMeshModule` → `compileMeshFunction`)의 `engineId`/`supports`/`rewriteNode` 배선은 Phase 3(`G-3`) 기반 작업으로 흡수하고, `StackBackend`(`STACK_ENGINE_ID = 4`) 구현은 보류한다([ADR-0006](./adr/0006-stack-backend-and-mesh-plugin.md)). `mineSuperoperators`/`compileNode`는 자기 직렬화 백엔드용 아티팩트 경로로 남긴다.
- `NodeRewriteContext`는 `{ fnId, nodeIndex, archetype, variantSeed, hotBlocks, slotReads }`이며, `MeshNodeView`는 `mesh/types.ts`의 노드 로컬 뷰다. 상세 계약은 [ADR-0006](./adr/0006-stack-backend-and-mesh-plugin.md)과 §4.15를 따른다.
