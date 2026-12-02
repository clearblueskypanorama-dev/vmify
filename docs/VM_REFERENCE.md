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
1. `{ let x; x }` → `ReferenceError`
2. `{ let x; typeof x }` → `ReferenceError`. `typeof undeclared`만 `"undefined"`
3. `let x = x;` → `ReferenceError` (선언 초기화 이전)
4. 센티널이 사용자 값으로 관측되면 안 된다 — 상수 풀·`arguments`·에러 메시지에 노출 금지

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

> 조사 중. 확정 후 작성.

## 6. `async`/`await` 정지·재개

> 조사 중. 확정 후 작성.

## 7. 예정된 장

구현 직전에 채운다: 프로퍼티 접근과 getter 평가 순서, 호출 인자 윈도(연속 슬롯), `for (let)` 컨텍스트 생성, 원시값 강제변환 순서(`+`의 ToPrimitive, `==` 추상 동등).
