# 기존 VM 참조 노트

> 목적: 우리가 ISA·IR을 확정할 때 참고한 외부 VM의 구현을 **결정 단위로** 기록한다.  
> 사용 규칙: 기능을 구현하기 **직전에** 해당 장을 채운다. 미리 전부 조사하지 않는다.  
> 각 장은 `엔진별 정리 → 함정 → 우리 결정` 순서를 따른다.

기록 시점: 2026-12-02. 대상 엔진: V8 Ignition, Lua 5.4, Hermes, QuickJS, Dalvik/ART, CPython 3.11.

---

## 1. `INC` / `DEC` — 증가·감소 연산

| 엔진 | opcode | 핵심 |
| :--- | :--- | :--- |
| V8 Ignition | `Inc` / `Dec` (+ 후위는 `ToNumeric` 선행) | 핸들러가 Smi/HeapNumber/BigInt/oddball을 디스패치. 후위는 변환된 옛 값을 먼저 스냅샷 |
| Lua 5.4 | `OP_ADDI` / `OP_ADD` | BigInt·`ToNumeric` 없음. 숫자 전용 |
| Hermes | `Inc rA, rB` (숫자 검사 생략) + `ToNumeric` | 프런트엔드가 `ToNumeric`을 먼저 방출 |
| QuickJS | `inc` / `dec`(1→1), `post_inc` / `post_dec`(1→**2**) | 후위가 옛 값과 새 값을 함께 남김 |

**의미 (후위 `x++`, `dst`는 옛 값 / `src`는 새 값을 받는다):**
```text
v0 = GetValue(src)                    # TDZ 검사는 여기서
n0 = ToNumeric(v0)                    # ToPrimitive(hint number) 후 Number 또는 BigInt
n1 = typeof n0 === "bigint" ? n0 + 1n : n0 + 1
src = n1                              # const면 TypeError. 변환 완료 후에만 쓴다
dst = n0                              # 전위형은 결과가 n1
```

**함정 (관측 가능한 동작):**
1. `let s = "5"; s++` → `s === 6`, 식의 값은 숫자 `5`(문자열 아님)
2. `let b = 1n; b++` → `2n`. `b + 1`을 방출하면 `TypeError`
3. `Number(v)`/`+v`는 `ToNumeric`이 아니다 — `({valueOf:()=>1n})++`는 `2n`, `+v`는 `TypeError`
4. `let x = NaN; x++` → `NaN` (throw 없음)
5. `let x = -0; x++` → `1`
6. `Symbol()++` → `TypeError`, **저장 전에** 던져 바인딩이 옛 값을 유지
7. `const c = 1; c++` → `TypeError` (ReferenceError 아님)

**우리 결정:** ISA에 `INC` / `DEC`(prefix, `RW` 1개)와 `POST_INC` / `POST_DEC`(`dst:W`, `src:RW`) 4개를 둔다. `ToNumeric`을 opcode 안에 내장해 이중 변환과 임시 슬롯을 없앤다. 프로퍼티 대상(`obj.x++`)은 lowering에서 GET → `POST_INC` → SET으로 푼다(getter/setter 각 1회 보장).

## 2. TDZ — 미초기화 바인딩

| 엔진 | 표현 | 검사 |
| :--- | :--- | :--- |
| V8 Ignition | `the_hole`과 별개인 `tdz_hole` | `LdaTdzHole`로 선언, 로드 후 `ThrowReferenceErrorIfTdzHole`(기본 블록 단위로 중복 제거) |
| Hermes | `Empty` | `LoadConstEmpty` + `ThrowIfEmpty` |
| QuickJS | `JS_UNINITIALIZED` | `set_loc_uninitialized`, `get_loc_check` 등 검사 내장 변형 |
| Lua 5.4 | 없음 | `nil`이 정상 값 |

**함정:**
1. `{ let x; x }` → `undefined`. 초기화 없는 선언은 **선언 지점에서** `undefined`로 초기화된다. TDZ는 선언보다 **앞선** 코드와 초기화식 자신에만 적용된다
2. `{ x; let x; }` → `ReferenceError` (진짜 TDZ)
3. `{ let x; typeof x }` → `undefined`. 반면 `{ typeof x; let x; }` → `ReferenceError`
4. `let x = x;` → `ReferenceError` (초기화식이 도는 동안은 아직 센티널)
5. `class C extends C {}` → `ReferenceError` (`extends` 평가 중 클래스 바인딩이 TDZ)
6. `for (let i = i; ...)` → `ReferenceError` (헤드 초기화식도 TDZ)
7. 센티널이 사용자 값으로 관측되면 안 된다 — 상수 풀·`arguments`·에러 메시지에 노출 금지

**우리 결정:** 슬롯은 `unknown[]`이라 태그 비트를 쓸 수 없으므로 **모듈 비공개 `Symbol()`**을 센티널로 쓴다(identity 비교). `LOAD_UNINIT`이 기록하고 `CHECK_TDZ`가 검사한다. `TYPEOF`도 같은 검사를 먼저 수행하며, 억제는 `TYPEOF_GLOBAL`(미해결 이름일 때만)에 한정한다.

## 3. 전역 접근 — global lexical, strict/sloppy, `typeof`

| 엔진 | 읽기 | 쓰기 |
| :--- | :--- | :--- |
| V8 Ignition | `LdaGlobal` / `LdaGlobalInsideTypeof` | `StaGlobal`, `StaLookupSlot`이 language-mode 비트로 strict/sloppy 분기 |
| Hermes | `GetGlobalObject` + `TryGetById` | `TryPutById`, `DeclareGlobalVar` |
| QuickJS | `get_var` / `get_var_undef` | `put_var`, `put_var_init`, `define_var` |
| Lua 5.4 | `_ENV` 업밸류 + `OP_GETTABUP` | `OP_SETTABUP` |

**의미 (순서가 규범):**
```text
LOAD_GLOBAL dst, name:
  1. 전역 lexical 셀 조회 (스크립트 최상위 let/const/class)
     — TDZ면 ReferenceError — 있으면 그 값
  2. name in globalThis 가 아니면 ReferenceError
  3. dst = globalThis[name]

STORE_GLOBAL name, src, strict:
  1. 전역 lexical 셀: const면 TypeError, TDZ면 ReferenceError
  2. 없으면 strict → ReferenceError
     sloppy → Reflect.defineProperty(globalThis, name, {value, writable:true, enumerable:true, configurable:true})
  3. 있으면 Reflect.set 실패 시 strict에서만 TypeError

TYPEOF_GLOBAL dst, name:  LOAD_GLOBAL과 같되 2번에서 던지지 않고 "undefined"
```

**함정:**
1. sloppy `undeclared = 1`은 전역을 만든다. 같은 코드가 strict면 `ReferenceError`
2. sloppy `undefined = 1`은 조용히 무시, strict는 `TypeError`
3. `typeof undeclared` → `"undefined"`, `undeclared` → `ReferenceError`
4. strict/sloppy는 모듈이 아니라 **opcode 피연산자**로 결정한다
5. `name in globalThis` + `globalThis[name]`은 Proxy 트랩을 두 번 호출한다 — 단일 트랩으로 표현 불가

**우리 결정:** 런타임 컨텍스트에 `globalLexical: Map<string, { value, const }>`를 둔다. `STORE_GLOBAL`은 `strict`를 즉시값 피연산자로 받는다. 생성은 `Reflect.set`이 아니라 `Reflect.defineProperty`를 쓴다(Proxy에서 존재하지 않는 프로퍼티 대입이 조용히 실패하는 것을 피하기 위해).

## 4. 셀(업밸류) 수명

| 엔진 | 방식 | 닫기 |
| :--- | :--- | :--- |
| Lua 5.4 | open upvalue가 **스택 슬롯을 직접 가리킴** | `OP_CLOSE A`(R[A] 이상 전부 닫기), `luaF_close`, `OP_RETURN` |
| V8 Ignition | 컨텍스트는 힙 객체 | 없음. `PopContext`는 체인 복원만 |
| Hermes | 환경도 힙 객체 | 없음. 루프 본문 스코프를 `IsLoopBody`로 표시 |
| QuickJS | 로컬 셀 | `close_loc` |

**함정:**
1. `for (let i = 0; i < 3; i++) a.push(() => i)` → `[0,1,2]`
2. `for (let i…) { a.push(()=>i); if (i===1) { i = 2; continue; } }` → `[0,2,3]` (셀 복사는 update **전**)
3. 본문에서 `i`를 변경하면 update 식이 그 값을 봐야 한다(같은 셀 공유)

**우리 결정:** 셀은 처음부터 독립 힙 객체이므로 aliasing이 없다 → **명시적 close opcode를 두지 않는다.** 규칙은 두 가지다: (a) 프레임을 pop할 때 슬롯 배열을 재사용하지 않는다(죽은 셀 참조 방지), (b) `for (let)`은 반복마다 새 셀을 만든다. 수명은 호스트 GC가 처리한다.

## 5. 예외 되감기 (`try`/`catch`/`finally`)

| | V8 Ignition | Dalvik/ART | Lua 5.4 | CPython 3.11 | Hermes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 핸들러 저장 | `HandlerTable`: `(start,end,target,context,prediction)` | `try_item[]`(정렬·**비중첩**) + `encoded_catch_handler` | 없음. C `lua_longjmp` 체인 | `co_exceptiontable`: `(start,size,target,depth,lasti)` | `HBCExceptionHandlerInfo{start,end,target}` |
| 디스패치 | 네이티브 스택 워크 | `FindCatchBlock` → `dex_pc` 설정 후 같은 루프 재진입 | `luaD_throw` → `longjmp` | 가상 스택을 `depth`까지 자르고 점프 | 선형 스캔 → `goto exception` |
| `finally` | **사본 1개 + 토큰 레지스터** | dex에 없음. 컴파일러가 본문 복제 | 없음 | **복제**(정상/예외 각 1부) | **복제**(각 출구마다) |
| 중단 완료 | `CMD_RETURN/BREAK/CONTINUE/RETHROW` 토큰 | 복제된 사본으로 분기 | 없음 | 각 출구에 인라인 사본 | 각 출구에 인라인 사본 |
| `await` | `SuspendGenerator` + `SwitchOnGeneratorState` | — | — | `YIELD_VALUE`, 프레임 유지 | `yield` + JS 드라이버 |

**조사에서 정정된 것:** Lua 5.4에는 `OP_PCALL`이 없다(`pcall`은 C 함수). Dalvik dex에는 finally 테이블이 없다(컴파일러가 복제).

**설계 권고:**
- **런타임 조회 구조는 중첩 범위 목록이 아니라 블록→핸들러 매핑**으로 둔다. IR 생성 후 각 블록을 **가장 안쪽** `ExceptionEntry` 인덱스에 매핑하고(`blockOwner`), 각 엔트리에 `outer`를 둔다. `THROW`는 던진 블록으로 O(1) 조회하고 전파는 `outer`를 따라간다. `tryStart..tryEnd`는 진단용으로만 남긴다. 블록이 try 경계를 가로지르면 분할한다(호출·`AWAIT`가 경계를 넘는 블록에 있으면 안 됨).
- **`finally`는 복제하지 않고 사본 1개 + 완료 스택**으로 구현한다. 복제는 코드를 늘릴 뿐 아니라 **`finally` 안의 `AWAIT` 재개 지점을 사본 수만큼** 만들어낸다. 완료 스택은 프레임 상태이므로 `await`가 끼어도 특별 처리가 필요 없다.
- **중단 완료 레코드**: `{ kind: NONE|THROW|RETURN|BREAK|CONTINUE, value, targetBlock, resumeEntry }`. `finally`에 들어갈 때 push, `END_FINALLY`에서 pop. `resumeEntry`는 같은 `finally`를 다시 타지 않게 막는다. `finally` 안에서 새 중단이 생기면 새 레코드가 push되어 기존 것을 덮는다 — `try{throw 1}finally{return 2}` 규칙 그대로다.

**함정 (관측 가능한 동작):**
1. `try{return 1}finally{return 2}` → `2`
2. `try{throw 1}finally{return 2}` → `2` (throw 억제)
3. `try{try{return 1}finally{return 2}}finally{log()}` → 바깥 finally 실행, 결과 `2`
4. `finally` 안의 `break`/`continue`가 대기 중 throw를 억제하고 제어를 바꾼다
5. `finally`에서 던진 예외가 원래 예외를 대체한다
6. `catch (e)` 바인딩은 진입마다 새로 만들고, 클로저는 그 바인딩을 캡처
7. `catch { let e = e }` → TDZ `ReferenceError`
8. catch 파라미터 구조분해가 **핸들러 본문 전에** 새 예외를 던질 수 있다
9. `await`가 낀 `finally`는 대기 중 throw를 정지 너머로 유지한다 — 동기적으로 거부되지 않는다
10. 제너레이터 `.return()`이 `try` 안에서 정지 중이면 `finally`를 실행한다

## 6. `async`/`await` 정지·재개

| 엔진 | 정지 | 재개 |
| :--- | :--- | :--- |
| V8 | `SuspendGenerator`가 레지스터 파일·컨텍스트·continuation을 저장 | `SwitchOnGeneratorState` 점프 + `ResumeGenerator`가 레지스터 복원 |
| CPython | `YIELD_VALUE` 후 eval 루프 반환, 프레임 유지 | `_PyEval_EvalFrameDefault` 재진입 |
| Hermes | `SaveGenerator`, `savedContext_` ArrayStorage + `nextIPOffset_` | `StartGenerator`가 `nextIP`로 점프 |

**설계 권고:** 우리 슬롯은 이미 힙에 있으므로 V8처럼 레지스터를 내보낼 필요가 없다. 최소 재개 상태는 `{ functionId, resumeBlock, slots, completionStack, pendingException, resumeMode, capability }`다. `AWAIT`는 `frame.resumeBlock`을 설정하고 드라이버에 `SUSPEND`를 반환하며, `Promise.resolve(v).then(...)`이 `{frame, mode, value}`를 **준비 큐**에 넣는다. 재진입은 "pc/slots 복원 → 프레임 push → 루프 계속"이다.

**→ 재개는 반드시 최상위 준비 큐를 통해 한다.** `.then` 안에서 동기적으로 이어서 실행하면 마이크로태스크 순서와 `INV-T1`(동기 부분은 동기 유지)이 동시에 깨진다.

**함정:**
1. `return await p`는 `return p`보다 마이크로태스크 한 턴이 늘어난다
2. `async function f(){ throw 1 }`은 동기적으로 던지지 않는다 — 호출자는 거부된 프롬프트를 받는다
3. `await` 중 정지된 프레임이 `refCount`를 잡아 Wipe가 보류된다(`N-10`)

**우리 결정 (구현 완료, 2026-12-02):** IR의 `AWAIT`는 `{ dstSlot, promiseSlot, resumeBlock }`이고, ISA에는 `AWAIT dst, promise, resumeTarget`(id 69, flow `jump`)로 내려간다. 런타임은 async 호출마다 **별도 실행 스택**(`{ frames, capability }`)을 만들고, 동기 접두부를 그대로 실행한 뒤 Promise를 반환한다. `AWAIT`는 프레임을 저장하고 반환하며, `Promise.resolve(v).then(...)`이 `{ frame, dst, awaitPc, resumePc }`로 재개한다.

- **거부 경로:** `await` 거부는 `AWAIT`의 pc에서 다시 throw하므로 async 함수 자신의 `try/catch/finally`가 잡는다.
- **미처리:** async 프레임에서 핸들러가 없으면 호출자로 전파하지 않고 capability를 거부한다(`async function f(){ throw 1 }`이 동기적으로 던지지 않는 규칙).
- **정지 시 스택:** `await`는 async 함수 본문에만 올 수 있어 정지 시점의 실행 스택은 async 프레임 하나다. 중첩 async 호출은 각자 독립 실행 스택을 쓴다.
- **`finally` 복제와의 관계:** 사본마다 독립적인 resume 블록이 생기므로 `await`가 `finally` 안에 있어도 동작한다. 대신 사본 수만큼 코드가 늘어난다. 완료 스택은 여전히 미도입이다.
- **범위:** async 화살표·함수 표현식(named 포함)을 지원한다. 화살표의 `this`는 생성 시점 값으로 클로저에 보관하고 호출 시 사용한다. (VM 클로저의 호스트 콜백 전달은 §18에서 실제 JS 함수 + `WeakMap` 모델로 해결됐다.)

**→ 구현 현황 (2026-12-02):** `try/catch/finally`를 지원한다. 백엔드가 블록 워드 오프셋과 핸들러 표를 생성하고, 인터프리터가 `try/catch`로 감싼 루프에서 예외를 받아 가장 안쪽 핸들러로 점프한다. 핸들러가 없으면 프레임을 pop하며 호출자로 전파한다.

**→ `finally` 전략 (2026-12-02, 임시):** 권고안은 "사본 1개 + 완료 스택"이지만, 지금은 **lowering 시점 복제**로 구현했다. 정상 완료·`return`·`break`·`continue`·예외 경로마다 finalizer를 복제하고, 예외 경로는 `finally` 후 재던지기 블록을 쓴다. 런타임에 완료 레코드가 필요 없어 단순하고, `return`/`throw`가 finally 안에서 대기 중 완료를 덮는 규칙이 자연스럽게 나온다. **`AWAIT`가 들어온 뒤에도 각 사본이 독립적인 재개 지점을 가져 그대로 동작함을 확인했다(2026-12-02).** 코드 크기가 문제가 되면 완료 스택 방식으로 재검토한다.

**→ 측정 주의:** 인터프리터 루프를 호스트 `try/catch`로 감싸면 느려질 수 있다는 우려가 있었지만, 같은 조건에서 비교하니 차이가 없었다. 처음 관측한 3배 저하는 **네이티브 기준선도 함께 2배 느려진 기계 부하** 때문이었다. 성능 회귀를 의심할 때는 반드시 같은 실행의 네이티브 기준선을 함께 본다.


## 7. 구조분해

| 결정 | 내용 |
| :--- | :--- |
| 범위 | 변수 선언, 함수 매개변수, `catch` 매개변수의 객체/배열 패턴. 기본값(`= v`), 중첩, 계산 키, 배열 hole, rest(`...`) 포함 |
| rest | 배열·객체 패턴 rest와 rest 매개변수는 §11에서 다룬다 |
| 대입 구조분해 | `[a, b] = x`, `({ a } = o)`, 중첩, 기본값, 멤버 대상(`[o.p] = x`), `for-of` 헤드의 비선언 대상. RHS를 먼저 평가한 뒤 대상 참조를 왼쪽부터 기록한다. 식별자는 기존 `storeReference`(const 검사 포함), 멤버는 object/key를 그 시점에 평가해 `SET_PROP` |
| 배열 패턴 | **이터레이터가 아니라 숫자 인덱스 `GET_PROP`**으로 읽는다. 배열·문자열·유사 배열은 일치하고 사용자 정의 이터러블은 불일치. `for-of`는 이터레이터를 쓰지만 패턴은 아직 인덱스 접근이다 |
| 기본값 | `SEQ(value, undefined)` + `JMP_IF_FALSE` 블록. 오른쪽은 값이 `undefined`일 때만 평가된다 |
| 매개변수 | 전부 단순 식별자면 인자 슬롯을 그대로 바인딩(기존 레이아웃, 오버헤드 없음). 하나라도 패턴/기본값이면 슬롯 `0..totalParams-1`을 staging으로 쓰고 프롤로그에서 순서대로 구조분해 |
| 매개변수 TDZ | staging 함수의 매개변수는 `LOAD_UNINIT`으로 시작한다. `f(a = b, b = 2)`는 `ReferenceError`, `f(a, b = a)`는 정상 |
| `catch` | 던진 값을 임시 슬롯에 받고 핸들러 프롤로그에서 구조분해한다. 핸들러 본문 전에 새 예외가 날 수 있다(§5 함정 8) |

**→ 조용한 오답 두 개를 함께 고쳤다.** 이전에는 `function f({ a })`와 `function f(a = 1)`이 거부되지 않고 잘못된 값을 냈다. 이제 둘 다 정확히 동작한다.

**알려진 차이:** 프로퍼티를 읽지 않는 빈 패턴 `let {} = null`은 네이티브가 `TypeError`를 던지지만 우리는 통과한다. 관측 가능한 차이는 이 경우뿐이다. 배열 rest의 인덱스 기반 차이는 §11을 참고.

## 8. `for-of`

| 결정 | 내용 |
| :--- | :--- |
| 반복자 획득 | `iterable[Symbol.iterator]()`를 한 번만 호출한다. `Symbol`은 `LOAD_GLOBAL` + `GET_PROP("iterator")`로 얻는다(지역 `Symbol` 섀도잉은 무시) |
| 반복 | 매 단계 `iterator.next()`를 `CALL_METHOD`로 부르고 `done`/`value`를 읽는다. `next` 프로퍼티를 매번 다시 조회하므로 루프 중 `next`를 교체하면 네이티브와 달라진다 |
| 바인딩 | 요소는 기존 패턴 lowering으로 쓴다. `let`/`const` 헤드 바인딩은 이터러블 평가 중 TDZ이고, 클로저가 캡처하면 반복마다 새 셀을 만든다(`for (let)`과 같은 규칙) |
| 조기 종료 | `break`·`continue`(바깥 루프)·`return`은 타깃 루프들의 `iterator.return()`을 안쪽부터 부른다. 본문/head 예외는 합성 핸들러가 close한 뒤 원래 예외를 rethrow한다. `next()` 자체가 던지면 close하지 않는다(native와 같다) |
| `for await` | §16과 같은 규칙이며 close 결과를 await한다 |

**→ 배열 fast path는 두지 않았다.** 네이티브 배열 이터레이터를 그대로 쓰므로 배열·문자열·`Map`/`Set`·사용자 이터러블이 같은 경로로 동작한다. 성능이 문제가 되면 인덱스 루프로 내리는 최적화를 Phase 2에서 검토한다.

**→ 구현 중 기존 잠재 버그를 고쳤다.** 캐시된 `undefined` 레지스터가 처음 정의된 블록 밖에서 읽히면 지배 정의가 없었다(예: 분기 안에서 처음 쓰고 루프 밖에서 다시 읽는 경우). 이제 같은 레지스터를 읽는 블록마다 `CONST`를 다시 내린다.

## 9. 템플릿 리터럴

| 결정 | 내용 |
| :--- | :--- |
| 연결 | cooked quasi 상수와 보간 식을 `ADD_ANY`로 왼쪽부터 이어 붙인다. 식 평가 → 다음 quasi 순서가 유지된다 |
| 빈 quasi | 생략하지 않는다. `` `${x}` ``가 `"" + x`를 거쳐야 항상 문자열이 된다 |
| 차이 | `${obj}`는 명세상 `ToString`이고 `"a" + obj`는 `ToPrimitive(default)`다. `Symbol.toPrimitive`를 가진 객체에서만 갈리고, 원시값은 일치한다. 전용 `TO_STRING` opcode는 Phase 2 후보 |
| 태그드 템플릿 | 문자열 배열·`raw`를 만들어야 해서 거부한다 |

**→ AST 주의:** `TemplateElement.value`는 `{ raw, cooked }`이고 `type`이 없어서 `asNode`로 읽을 수 없다. 속성을 직접 읽어야 한다.

## 10. `class`

| 결정 | 내용 |
| :--- | :--- |
| 값 | 전용 `VmClass{ ctor: VmClosure \| null, prototype, name, parent }`. `MAKE_CLASS dst, ctor, parent, name` 1개를 추가했다(ISA 71→76). `prototype`과 `name`은 실제 프로퍼티라 `GET_PROP`/`SET_PROP`으로 그대로 접근한다 |
| `new` | `Object.create(prototype)`으로 인스턴스를 만들고 VM 생성자를 `thisVal = instance`로 실행한다. `RET`에서 생성자가 객체를 반환하면 그 값을, 아니면 인스턴스를 쓴다. 생성자가 없으면 부모 생성자로 인자를 넘기고, 조상에도 생성자가 없으면 인스턴스를 바로 쓴다 |
| 메서드 | 생성자·메서드는 기존 함수 lowering을 그대로 쓴다. 프로토타입 메서드는 `GET_PROP(class, 'prototype')`에, 정적 메서드는 클래스 값에 `SET_PROP`한다. 메서드는 인스턴스마다 공유된다 |
| 상속 | `extends`는 **VM 클래스만** 받는다. `C.prototype`의 [[Prototype]]을 `B.prototype`으로, `C` 값의 [[Prototype]]을 `B`로 연결해 인스턴스·정적 상속을 호스트 체인으로 해결한다. 다른 생성자는 클래스 평가 시점에 `TypeError` |
| `super` | 메서드 클로저에 `home`(인스턴스 메서드·생성자는 `C.prototype`, static은 `C`)을 저장하고 호출 시 프레임으로 넘긴다. `super.m`은 `Object.getPrototypeOf(home)`에서 찾아 `this`를 현재 `thisVal`로 호출한다(`GET_SUPER`/`CALL_SUPER`). 화살표는 생성 시점 `home`을 물려받는다 |
| `super()` | `NEW`가 만든 인스턴스를 그대로 부모 생성자에 넘긴다(`SUPER_CALL`). 반환된 객체는 `SET_THIS`로 현재 `this`와 생성자의 암묵적 반환값을 함께 교체한다. 두 번째 호출은 `ReferenceError` |
| 이름 | 클래스 스코프의 내부 이름 바인딩은 **모든 메서드 정의를 평가한 뒤** 초기화한다. 그래서 `class C { [C.name]() {} }`는 native처럼 `ReferenceError`(TDZ)다 |
| `typeof` | `TYPEOF`가 `VmClass`와 `VmClosure`를 `"function"`으로 보고한다 |
| 거부 | `extends null`, 네이티브 슈퍼클래스(런타임 `TypeError`), `super.x = v` 대입, 필드, `#private`, getter/setter, static 블록 |
| 알려진 차이 | 익명 클래스 표현식의 이름 추론(`const C = class {}` → native `C.name === "C"`)을 하지 않아 `""`다. 파생 생성자에서 `super()` 전 `this` 접근이 TDZ가 아니다. 객체 리터럴 메서드의 `super`는 lowering에서 거부하고, 생성자 안 화살표의 `super()`는 런타임 `TypeError`다. `VmClass`는 `ctor`·`parent`를 own 프로퍼티로 노출한다 |

**→ `instanceof VmClass` 대신 WeakSet 브랜드를 쓴다.** 정적 상속을 위해 클래스 값의 [[Prototype]]을 부모로 바꾸면 `instanceof`가 깨진다. `VmClass` 생성 시 WeakSet에 등록하고 `NEW`/`MAKE_CLASS`/`TYPEOF`가 그것으로 판별한다.

**→ 스코프 패스는 이미 클래스 스코프를 만들고 있었다.** `visitClass`가 클래스 스코프와 내부 이름 바인딩, 메서드 함수 스코프까지 계산했으므로 lowering은 값 생성과 설치만 하면 됐다. 다만 내부 이름 바인딩이 TDZ로 선언되지 않아 계산 키에서 조용히 `undefined`를 읽던 문제를 함께 고쳤다.

## 11. rest (`...`)

| 결정 | 내용 |
| :--- | :--- |
| rest 매개변수 | `REST_ARGS dst, start`가 프레임의 실제 인자 배열을 `start`부터 잘라 배열을 만든다. 앞 매개변수는 기존 staging 프롤로그를 그대로 쓰고, rest는 마지막에 바인딩한다 |
| 배열 패턴 rest | `ARRAY_REST`가 `start`부터 `length`까지 **숫자 인덱스**로 모은다. 기존 배열 패턴과 같은 규칙이라 배열·문자열·유사 배열은 일치하고 `Map`/`Set` 같은 임의 이터러블은 빈 배열이 된다 |
| 객체 패턴 rest | `OBJECT_REST`가 own enumerable 문자열·심볼 키를 `Reflect.ownKeys` 순서로 복사하고, 먼저 평가한 키(계산 키 포함)는 제외한다. 원시값은 박싱하고 `null`/`undefined`는 `TypeError` |
| 적용 범위 | 변수 선언, 함수 매개변수, `catch` 매개변수, 대입 구조분해, `for-of` 헤드 |

**→ 객체 rest 제외 키는 평가 시점 값을 쓴다.** 계산 키를 두 번 평가하지 않도록, 패턴을 왼쪽부터 훑으며 키 슬롯을 모아 두었다가 rest에서 제외 배열로 넘긴다. 숫자 키는 런타임에서 문자열 프로퍼티 키로 정규화한다.

**→ 알려진 차이:** 배열 rest는 이터레이터가 아니라 인덱스 기반이라 `length`가 없는 `Map`/`Set`은 빈 배열이 되고, 숫자 같은 비이터러블도 native의 `TypeError` 대신 빈 배열이 된다. 배열 hole은 `undefined`로 채운다.

## 12. named function expression

| 결정 | 내용 |
| :--- | :--- |
| 스코프 | 함수 스코프 바깥에 `function-name` 스코프를 만들고 이름을 불변 바인딩으로 선언한다. 본문의 `let`/`var`/매개변수는 이름을 정상적으로 가린다 |
| 평가 | 함수 식을 평가할 때마다 이름 셀을 새로 만든다(`CELL_NEW`). 다른 캡처와 함께 `MAKE_CLOSURE`에 넘기고, 클로저 생성 직후 `CELL_SET`으로 자기 참조를 넣는다 |
| 재귀 | 이름은 본문과 기본값에서 보이며, 재귀·중첩 화살표·클래스 메서드 캡처·기본값 매개변수가 같은 셀을 본다 |
| 재할당 | 이름은 불변이므로 대입·증감·구조분해 대입을 `const`와 같이 lowering에서 거부한다(native는 strict `TypeError`) |
| 이름 조회 | 이름은 함수 식 바깥에서 보이지 않는다 |

**→ 평가마다 새 셀:** 같은 함수 식을 루프나 팩토리에서 여러 번 평가해도 각 클로저가 자기 이름 셀을 갖는다. 서로 다른 평가의 클로저는 `false`로 비교된다.

**알려진 차이:** 이름 재할당은 native의 런타임 `TypeError` 대신 lowering에서 거부한다. `function.name`은 VM 함수 값에서 `undefined`다(기존 한계).

## 13. `switch`·레이블

| 결정 | 내용 |
| :--- | :--- |
| 테스트 순서 | discriminant를 한 번 평가하고, 케이스 테스트를 소스 순서대로 `SEQ`(엄격 동등) + `JMP_IF_FALSE`로 연결한다. `default` 위치와 무관하게 모든 테스트를 평가한다 |
| 본문 | 케이스 본문은 소스 순서대로 연결되어 fallthrough한다. `break`는 switch exit으로, `continue`는 바깥 루프로 간다 |
| 스코프 | 케이스 본문은 switch 노드 시작의 공유 `block` 스코프를 쓴다. discriminant는 바깥, 케이스 테스트는 안쪽에서 평가하므로 뒤 케이스의 `let`은 TDZ다 |
| 레이블 | 연속 레이블을 벗겨 반복문·`switch` 점프 타깃에 붙인다. 그 외 문장은 자체 exit 블록을 갖는 `label` 타깃으로 감싼다 |
| 점프 종류 | 라벨 없는 `break`는 `loop`·`switch`만, `continue`는 `loop`만 대상으로 한다. 라벨 점프는 이름으로 찾고, 루프가 아닌 레이블로의 `continue`는 거부한다 |
| `finally` | 점프 타깃이 진입 시점 `finally` 깊이를 기록하고, `break`/`continue`는 그보다 안쪽 finalizer만 실행한다 |

**→ 기존 `finally` 버그를 함께 고쳤다.** 이전에는 `break`/`continue`가 모든 finalizer를 실행해서, `try { while (...) { break; } ... } finally {...}`에서 루프 밖 `finally`가 조기에 실행됐다. 이제 타깃 깊이까지만 실행하므로 native와 순서가 같다.

## 14. spread

| 결정 | 내용 |
| :--- | :--- |
| 호출 인자 | spread가 하나라도 있으면 인자를 런타임 배열로 조립한다(`ARR_NEW` + `ARR_PUSH`). callee·receiver·computed key를 먼저 평가한 뒤 인자를 소스 순서대로 채운다 |
| 호출 opcode | `CALL_ARGS`(direct·method), `NEW_ARGS`(`new`), `SUPER_CALL_ARGS`(`super()`)만 추가했다. 메서드 호출은 `GET_PROP`/`GET_SUPER`로 함수를 먼저 얻고 receiver를 `thisVal`로 넘긴다 |
| `this` | direct 호출은 `undefinedSlot()`, 메서드는 receiver, 화살표는 클로저가 캡처한 `this`를 쓴다(기존 `CALL`/`CALL_METHOD`와 동일) |
| 배열 spread | **이터레이터 프로토콜**을 lowering에서 직접 편다. 구조분해의 숫자 인덱스 방식과 다르며, VM 클로저 이터레이터도 `CALL_METHOD`로 호출되므로 동작한다 |
| 객체 spread | own enumerable 문자열·심볼을 own-key 순서로 `CreateDataProperty` 복사한다. getter는 한 번 실행되고, own `__proto__` 키는 데이터 프로퍼티로 남는다. `null`/`undefined`는 무시한다(객체 rest는 `TypeError`) |
| 빠른 경로 | spread가 없는 호출·`new`·배열 리터럴은 기존 고정 인자 창(`argStartSlot`)과 `ARR_NEW`를 그대로 써서 바이트코드가 변하지 않는다 |

**→ 배열 spread를 런타임 헬퍼(`for...of`)로 처리하면 VM 클로저 이터레이터가 깨진다.** 호스트 엔진은 `VmClosure`를 callable로 보지 않으므로 `source is not iterable`이 된다. `for-of` lowering과 같은 인라인 루프로 옮겨 VM·네이티브 이터레이터를 모두 지원한다.

**→ spread는 예외 시 `iterator.return()`을 부르지 않는다.** native도 `next`·`done`/`value` getter 오류 모두 close하지 않는 것을 확인했다. `for-of`/`for await` 본문 예외와 다른 규칙이므로 spread에는 close를 넣지 않았다. VM 클로저를 이터레이터로 쓰는 경우 `next()`는 정상 호출되지만, 네이티브 콜백으로 넘기는 것은 여전히 지원하지 않는다.

## 15. `arguments`

| 결정 | 내용 |
| :--- | :--- |
| opcode | `GET_ARGS dst`가 현재 프레임의 `arguments` 객체를 반환한다. 프레임에 캐시해 호출당 한 번만 만들고, `arguments === arguments`가 성립한다 |
| 초기화 시점 | `usesArguments`인 함수는 **프롤로그**에서 `GET_ARGS`를 `arguments` 바인딩에 쓴다. 기본값 평가보다 먼저 실행되므로 `function f(a = arguments.length) {}`가 실제 인자 수를 본다 |
| 화살표 | 화살표에는 `arguments` 바인딩이 없으므로 스코프 패스가 바깥 함수 바인딩으로 해석한다. 기존 클로저 캡처(셀)로 같은 객체를 보므로, 참조마다 `GET_ARGS`를 내리는 방식과 달리 화살표 프레임을 잘못 읽지 않는다 |
| 엄격 모드 | lowering이 모듈 전용이라 항상 strict다. `isMappedArguments`는 `false`이고 인덱스는 스냅샷이며, 매개변수와 `arguments[i]`가 서로 영향을 주지 않는다 |
| 객체 형태 | 인덱스는 쓰기·열거·설정 가능, `length`는 실제 인자 수, `Symbol.iterator`는 `Array.prototype.values`, `callee`는 `TypeError`를 던지는 접근자다. 배열이 아니므로 `Array.isArray`는 `false` |
| 전파 | `FunctionIR.usesArguments`/`isMappedArguments`에 스코프 패스 결과를 그대로 복사한다(이전에는 항상 `false`) |

**→ 이전에는 `arguments`가 조용히 `undefined`였다.** 스코프 패스는 바인딩을 만들었지만 IR에 플래그가 전달되지 않았고 `GET_ARGS`가 ISA·런타임에 없어서, 미초기화 슬롯을 읽었다.

**알려진 차이:** 실제 Arguments exotic이 아니므로 `Object.prototype.toString.call(arguments)`는 `[object Object]`다. `Symbol.toStringTag`를 붙이면 own 심볼 키로 관측되므로 넣지 않았다. mapped arguments(슬로피 전용)는 지원하지 않는다.

## 16. `for await`·최상위 `await`

| 결정 | 내용 |
| :--- | :--- |
| `for await` | `iterable[Symbol.asyncIterator]`가 `null`/`undefined`면 `Symbol.iterator`로 폴백하고, 폴백 여부를 `syncFallback` 슬롯에 기록한다. 이터레이터 메서드는 이미 얻은 함수를 `CALL_ARGS`로 호출한다 |
| step 대기 | `next()` 결과를 async·sync 모두 `AWAIT`로 기다린다. async 이터레이터는 Promise를, sync 이터레이터는 step 객체를 반환해도 같은 경로로 처리된다 |
| 값 대기 | sync 폴백일 때만 `value`를 한 번 더 `AWAIT`한다. `AsyncFromSyncIterator`와 같아 `[Promise.resolve(1)]`이 `1`로 풀린다 |
| 루프 구조 | 기존 `for-of`와 같은 test/body/exit 블록을 쓰고 `break`/`continue` 타깃도 동일하다. `AWAIT` terminator가 재개 블록을 만들 뿐이다 |
| 최상위 `await` | 모듈 AST를 훑어 함수 밖 `AwaitExpression`/`for await`가 있으면 엔트리 함수를 `isAsync: true`로 빌드한다. 함수 본문은 자기 await를 소유하므로 탐색에서 건너뛴다 |
| 실행 | `runVm`은 이미 async 엔트리를 `startAsync`로 실행하므로, 최상위 `await` 모듈은 Promise를 반환한다. 새 ISA·런타임 opcode는 없다 |
| 거부 | async 함수 밖 `for await`는 lowering에서 거부한다(파서가 이미 막지만 방어) |

**→ `for await`는 별도 opcode가 필요 없었다.** `AWAIT`가 terminator라 재개 지점을 블록으로 표현할 수 있어, 동기/비동기 이터레이터와 값 대기를 모두 기존 IR로 조립한다.

**→ close:** `for await`의 조기 종료는 §17의 규칙을 그대로 따르며 close 결과를 await한다. sync 폴백의 `return` 결과 내부 promise를 다시 await하지 않는 것은 아주 좁은 차이다. 최상위 `await` 모듈의 native 오라클은 data URL 모듈이다.

## 17. `iterator.return()`

| 결정 | 내용 |
| :--- | :--- |
| 공유 스택 | `finally` 본문과 iterator close를 하나의 abrupt-action 스택에 쌓는다. `break`/`continue`/`return`이 안쪽부터 실행하므로 "안쪽 finally → close → 바깥 finally" 순서가 native와 같다 |
| 점프 깊이 | `JumpTarget.actionDepth`는 `break`가, `continueDepth`는 `continue`가 실행할 깊이다. `break`는 타깃 루프의 close까지, `continue`는 타깃 루프의 close를 제외한다 |
| close 절차 | `closeState`를 먼저 `true`로 쓴 뒤 `iterator.return`을 조회한다. `null`/`undefined`면 생략하고, 있으면 `CALL_ARGS`로 호출한다. `for await`는 결과를 await한다 |
| 정상 종료 검사 | `break`/`continue`/`return` 경로는 `REQUIRE_OBJECT`로 결과가 객체인지 확인하고 아니면 `TypeError` |
| throw 경로 | 루프 본문 블록 범위에 합성 예외 엔트리를 둔다. catch는 close(오류 삼킴) 후 원래 예외를 rethrow하고, close 자체의 오류는 중첩 엔트리로 삼킨다 |
| 중복 방지 | close가 던진 오류가 루프 핸들러로 다시 들어오면 `closeState`가 `true`라 close를 건너뛰고 rethrow만 한다. native처럼 `return()`은 한 번만 호출된다 |
| `next()` 예외 | `next()`는 test 블록에서 실행되므로 핸들러 범위 밖이다. close하지 않는다 |
| 재진입 | `runAbruptActions`는 action을 pop한 뒤 실행한다. finally 안의 새 `return`이 남은 바깥 action을 계속 실행하므로, 기존에 누락되던 중첩 finally `return`도 함께 고쳐졌다 |

**→ 합성 핸들러의 범위는 블록 id 구간이다.** 그래서 close를 여는 블록보다 rethrow 블록을 먼저 만들어야 구간에 rethrow가 포함되지 않는다. 이 순서를 반대로 두면 원래 예외가 close 핸들러로 다시 잡혀 무한 루프가 된다.

**→ 함께 고친 버그:** `functionValue`가 캡처 셀 창을 1칸만 예약해, 셀을 2개 이상 캡처하는 함수 값을 마지막에 만들면 `slot_out_of_range`가 났다. `contiguous`로 전체 창을 예약한다.

**알려진 차이:** sync 폴백 `return` 결과의 `value`가 promise면 native는 그 값까지 await하지만 여기서는 결과 객체만 확인한다.

## 18. 네이티브 콜백

| 결정 | 내용 |
| :--- | :--- |
| 함수 값 | VM 함수는 **실제 JS 함수**다. `fnId`·`cells`·`thisVal`·`home`·`context`는 모듈 `WeakMap<Function, VmClosureMeta>`에 둬서 함수의 own 프로퍼티를 건드리지 않는다 |
| 호스트 호출 | 함수 본문이 `makeFrame` + `drive`로 **독립 실행 스택**을 돌려 값을 반환한다. async 함수면 `startAsync`의 Promise를 반환하고 native가 그대로 채택한다 |
| VM 내부 호출 | `closureMetaOf(callee)`로 메타를 꺼내 현재 프레임 루프에서 `enter`한다. 래퍼 홉이 없어 핫 호출 경로가 유지된다 |
| `this` | 일반 함수는 호스트가 넘긴 `this`, 화살표는 생성 시점 `thisVal` |
| `new` | 래퍼의 `new.target` 검사로 `TypeError` |
| `typeof` | 실제 함수라 `"function"`이 자연히 나온다. `VmClass`만 특례한다 |
| 정체성 | 클로저 하나당 함수 객체 하나이므로 `f === f`, 배열 `indexOf`, `bind`/`call`/`apply`가 동작한다 |

**→ 호스트 재진입은 독립 실행 스택을 쓴다.** `RUNTIME_CONTRACT.md` §2.2가 요구하는 모델과 같다. 기존 `drive`가 재진입해도 프레임 배열이 분리되므로 안전하다. 클로저가 `context`를 보유하므로 실행이 끝난 뒤 timers/promise가 호출해도 동작한다.

**알려진 차이:** `function.name`은 빈 문자열, `length`는 0이다(`VmFunction`에 원래 길이 메타데이터가 없음). `Function.prototype.toString`은 래퍼 소스를 보여준다. 호스트 호출마다 새 실행 스택을 쓰므로 `maxCallDepth`가 경계마다 새로 시작한다.

### 18.1 Phase 1 감사 수정 사항 (2026-12-02)

| 항목 | 원인 | 결정 |
| :--- | :--- | :--- |
| `RegExp` 리터럴 | `oxc-parser`의 `Literal.regex`는 `type`이 없는 평면 객체라 `asNode`가 무시했고, 상수 풀에 `new RegExp`를 공유하면 `.lastIndex`가 오염됨 | `lower/expressions.ts`에서 `node.regex`를 직접 읽고, `RegisterBackend`가 `kind: 'regexp'`를 전용 `NEW_REGEXP`(id 86)로 내려 핫 `CONST`에 분기 없이 매 평가 새 인스턴스를 생성 |
| 원시값 `delete` | `Reflect.deleteProperty`가 비객체에서 `TypeError`를 던져 `delete (1).a`가 네이티브(`true`)와 불일치 | `DEL_PROP`에서 `null`/`undefined`만 `TypeError`로 거르고 나머지는 `Object(target)` 박싱 후 삭제 |
| 중첩 핸들러 선택 | `handlerAt`이 `handler.tryStart >= best.tryStart`로 판정해, 시작 블록이 같은 `[inner, outer]`에서 바깥 핸들러가 예외를 가로챔 | 구간 길이(`tryEnd - tryStart`)가 엄격히 좁은 핸들러를 우선하고, 동일 구간이면 앞쪽(innermost-first, `IR.md` §2)을 유지 |
| 중복 `case` 방지 | 상속 도입 시 이전 4워드 `case Op.MAKE_CLASS:`가 데드 코드로 잔존 | 데드 arm 제거 및 `regressions.test.ts`에 `vm.ts` 내 중복 `case Op.*` 정적 검사 추가 |

## 19. 예정된 장

구현 직전에 채운다: 프로퍼티 접근과 getter 평가 순서, 호출 인자 윈도(연속 슬롯), `for (let)` 컨텍스트 생성, 원시값 강제변환 순서(`+`의 ToPrimitive, `==` 추상 동등).

## 20. 함정 코퍼스

1~6장의 함정은 `packages/core/test/opcodes.test.ts`에 인코딩되어 있다. 2026-12-02에 65개 적대적 케이스를 별도로 생성해 Node v26에서 기대값을 검증했고, 그중 현재 ISA로 표현 가능한 것을 테스트로 옮겼다.

**→ 적대적 케이스 생성은 서브에이전트에 맡기는 것이 효과적이었다.** 문서만 읽고 만든 케이스가 문서의 오류(`{ let x; x }`를 `ReferenceError`로 적은 것)를 잡았다.

**→ 아직 인코딩하지 못한 것:** `try/catch`가 필요한 케이스(던진 값 identity, catch 바인딩), `delete` 전역, `globalThis` Proxy 트랩 횟수. 각각 예외 구현·`DEL_PROP`·문서화된 한계로 남긴다.
