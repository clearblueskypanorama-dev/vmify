# `vmify` 혼돈의 수풀(Chaos Canopy) 아이디어 카탈로그

> 본 문서는 `M2.3`(Chaos Canopy v1) 및 Phase 3 확장을 위해 수집·검증한 **혼돈 VM 후보 아이디어 카탈로그(탐색·선별용)**다.  
> 정규 설계 기준과 계약은 [SPEC.md](./SPEC.md), [ADR-0005](./adr/0005-role-archetypes-and-chaos-canopy.md), [RUNTIME_CONTRACT.md](./RUNTIME_CONTRACT.md), [THREAT_MODEL.md](./THREAT_MODEL.md)를 따른다.

---

## 1. `vmify` 공통 계약 필터 (채택 기준)

모든 Chaos Canopy 후보 엔진·기법은 아래 7개 불변식을 통과해야 채택 가능하다:

1. **100% 동기 (`INV-T1`)**: `Promise`, `async`, `queueMicrotask`, `setTimeout`, `MessageChannel`, `DecompressionStream` 금지.
2. **100% CSP-Safe**: `eval`, `new Function`, Wasm 미사용.
3. **Strict-Mode 표준 ECMAScript**: `with`, V8 비표준 API, 스펙이 정규화를 허용하는 `NaN` 비트 페이로드 의존 금지.
4. **교차 1회용 무상태 (`P2-3`)**: 모든 작업 상태는 경계 진입 시 `opaqueTicket`에서 결정적으로 유도하고 탈출 시 즉시 폐기. 노드 인스턴스에 실행 간 상태를 남기지 않는다(재귀·`Promise.all`·LRU Wipe·차등 테스트 결정성 보장).
5. **정상 도구 호환 ([THREAT_MODEL.md §5.2](./THREAT_MODEL.md))**: 정상 실행 경로에서 `throw` 예외를 제어흐름으로 쓰지 않는다(DevTools *Pause on Caught Exceptions* 및 APM 충돌 방지).
6. **임의 JS 값 보존**: `frame.slots[]`에는 숫자뿐 아니라 객체 참조·문자열·`Symbol`·`BigInt`·`undefined`·`-0`·`NaN`·TDZ 센티넬이 들어 있다. 슬롯 값 자체를 비트 배열로 가정하지 않는다.
7. **물리 템플릿 공유·초소형 크기 (`P2-4`, `P2-5`) & Kerckhoffs 정직성**: 엔진당 ~150~450 B(min) 목표, `loopDepth >= 1` 핫 루프 외부 경계 전용, 공격자가 `vmify` 소스를 열람할 수 있음을 전제로 방어 계층을 평가한다.

---

## 2. 초기 아이디어 10선 트리아지 (Round A)

초기 구상 10종을 §1 계약 필터로 분류한 결과다.

### Tier A — 즉시 채택 적합 (계약 100% 준수)

| # | 기법 | 판정 및 반영 조건 |
| :-: | :--- | :--- |
| **6** | **의미론적 위장 (Semantic Camouflage)** | **전 혼돈 VM 공통 외피(Skin)로 적합.** 실행 비용 0, 크기 증가 거의 0. 단, 미니파이어/식별자 정규화 이후에는 약화되므로 단독 방어가 아니라 구조적·트레이스 기법(§3.3)의 외피로 결합하고, 고정 사전 대신 시드 기반 조합 생성을 사용한다. |
| **10** | **제너레이터 탁구 VM (`function*`)** | **매우 적합.** `.next(val)`은 마이크로태스크 없는 100% 동기 상태 머신(`INV-T1`). 경계마다 지역 제너레이터 2~3개를 띄워 탁구 친 뒤 폐기하면 `P2-3` 무상태도 완벽 충족(~200~300 B). |
| **2** | **2D 그리드 PC (Befunge-lite) & OISC (`SUBLEQ`)** | **매우 적합.** 2D 그리드(`Uint8Array` + `(x, y, dx, dy)`)는 ~250 B로 소형·V8 친화적이며 1D 역컴파일러 패턴을 파괴한다. `OISC`는 바이트코드 팽창이 크므로 Phase 3 경계 순수 연산 납치용으로 유지한다. |
| **1** | **기생형 JS 시맨틱 VM (`Proxy` / `Symbol.toPrimitive`)** | **적합 (경계 1회용 한정).** `slots[]`를 영구 래핑하지 말고 경계 진입 시 1회용 지역 `Proxy`(`get`/`set`/`has`/`deleteProperty`)에 슬롯 스왑과 라우트 누산을 숨긴다. |
| **4** | **자가 포식형 바이트코드** | **조건부 매우 적합 (`P2-3` 수정 필수).** 공유 노드 버퍼를 직접 덮어쓰면 재귀·`Promise.all`에서 즉시 파손되므로, 경계 진입 시 **초소형 슬라이스(20~60 B)를 지역 버퍼로 복사해 실행하며 자가 파괴**해야 무상태·결정성을 지킨다. |

### Tier B — 조건부 채택 (설계 제약 필수 · `hardened` / Phase 3)

- **#3 오염 폭발 (가역 셀룰러 오토마타 / 미니 Feistel)**: `slots[]` 원소(객체·`Symbol`·TDZ 등)는 비트 연산 불가 → **슬롯 인덱스 순열(`π_A → π_B`), `opaqueTicket` 라우트 공간, 또는 IR에서 `int32`가 증명된 슬롯 쌍**에만 한정 적용한다.
- **#9 프로토타입 체인 워킹 (`Object.create` + getter + `Object.setPrototypeOf`)**: `setPrototypeOf`의 V8 Hidden Class 탈최적화가 외부로 번지지 않도록 **경계 1회용 소형 객체 3~6개**에만 국한한다.

### Tier C — 보류 / 기각 권고 (엔진·계약 충돌)

- **#5 `NaN`-Boxing / IEEE-754 하위 51비트 페이로드 — 기각 (대체재: §3.2 `2-2`)**: ECMAScript §6.1.6.1은 모든 `NaN` 비트 패턴의 정규화(canonicalization)를 허용하므로, JS 숫자 연산/저장 경로에서 페이로드가 유실될 수 있다. 대신 **§3.2의 `DataView` 비정렬 혼합 엔디언 + `Uint8ClampedArray` ALU**로 안전하게 대체한다.
- **#8 예외 구동형 제어 흐름 (`try/catch/finally` 점프) — 기본 프리셋 기각**: 정상 실행마다 `throw`를 발생시키면 DevTools *Pause on Caught Exceptions* 및 APM과 정면 충돌한다([THREAT_MODEL.md §5.2](./THREAT_MODEL.md) 위반). 도입하더라도 `hardened` 비호환 Opt-in으로만 격리한다.
- **#7 정규표현식 백트래킹 연산기 — 보류 (`hardened` 축소판만 허용)**: 전방탐색+역참조 백트래킹은 ReDoS·컴파일 비용 위험이 크다. 사용 시 선형 시간 `replace` 캡처 그룹 디스패처로 축소해야 안전하다.

---

## 3. 3축 확장 아이디어 15선 (Round B — 서브에이전트 브레인스토밍)

기존 10선과 중복 없이 **① 기괴한 계산 모델**, **② JS 엔진의 어두운 구석**, **③ LLM 인지 해킹** 3개 축으로 확장한 15종이다.

### 3.1 축 1 — 기괴한 계산 모델 (Esoteric Computation Models, 5종)

| ID | 모델명 | 계산 원리 & `π_A→π_B` / 라우트 산출 | 예상 크기(min) | 강점 및 제약 |
| :-: | :--- | :--- | :---: | :--- |
| **E-1** | **`BraidQuandle-VM`** | Artin 꼬임군($B_n$) 인접 스왑(`o>=0` $\sigma_o$, `o<0` $\sigma_{\sim o}^{-1}$) × 가역 Alexander Quandle(`3x - 2y mod 256`, 역원 `171`). 4-레인 색상 벡터 `c[0..3]`이 `(nextNodeId, nextPc)`를 복원. | **~282 B** | **역실행으로 `opaqueTicket` 합성 → 목적지 테이블 0 B.** 이중 스왑 $\sigma_i^2$는 `slots[]`엔 항등원이지만 `c[]`를 변형해 DCE 함정 형성. Reidemeister III로 빌드별 꼬임열 다형화. *(단독 시 $\mathbb{Z}_{256}$ 선형 → `hardened`는 비선형과 체이닝)* |
| **E-2** | **`RotorWalk-VM`** | Propp 로터-라우터(결정적 오일러 보행): 정점 `u` 방문마다 출구 로터 `r[u]` 1칸 회전 후 이웃 `v`와 `slots[u]↔slots[v]` 스왑, 자기 루프(`v===u`)에서 정지. 궤적+최종 로터 FNV-1a 해시 OTP로 목적지 복원. | **~319 B** | 삼각 보행(`u→a→b→u`)이 정확히 호환 `(a,b)`만 남겨 $O(n)$ 합성·100% 정지 보장. 정점 출구가 방문마다 변해 정적 그래프 전개 차단. *(다중 간선 중첩 시 LCM 패딩 필요)* |
| **E-3** | **`FracSlot-VM`** | Conway FRACTRAN: 단일 `BigInt` 상태 `n`(짝수 시작)에 규칙 `[p, q(even), a, b]` 중 `n % q === 0n`인 첫 규칙 발화 → `n = (n/q)*p` + `slots[a]↔slots[b]` + `i=0` 리셋. 홀수 도달 시 정지, `n >> 1n`이 목적지. | **~195 B** | PC·분기문 0개. 한 분수 테이블에 다중 진입 티켓(서로 다른 소인수 지수) 중첩 가능. *(`BigInt` 나눗셈 비용 → Cold 경계 ≤ 30스텝 제한)* |
| **E-4** | **`TamariRope-VM`** | Catalan 이진트리 Zipper(`0/1` 하강, `2` 상승, `3` 서브트리 `Mirror`, `4/5` `Zig`/`Zag` 회전). 리프 `[val]`(내부 노드의 `c[1]`은 항상 Array라 `val===undefined`와 무충돌). 종료 DFS로 `π_B` 복원 + **Dyck 괄호 형상 해시** OTP로 목적지 복원. | ~345 B | `Zig`/`Zag`는 `slots[]` 중위 순서를 안 바꾸지만 `Mirror` 구간과 최종 Dyck 형상 해시를 결정해 정적 요약·DCE를 교란. |
| **E-5** | **`CombinatorSpine-VM`** | 무변수 `SKI+C` 조합논리 최좌외곽 스파인 스택 축약기(재귀 없음). `opaqueTicket` 비트를 Church Boolean(`K`/`[K,I]`)으로, `slots[i]`를 `[s[i]]` 박싱해 적용 → `W`/`R` 정상형으로 `π_B`와 목적지 방출. | ~390 B | 조건문·주소 산술 0개. **Tier 2 정적 LLM 저항 최강**(20~40노드 조합자 DAG 정적 축약 불능). *(컴파일러에 η-축약·후위 직렬화 필요)* |

```js
// [E-1] BraidQuandle-VM 스케치 (~282 B min, 무테이블·가역·임의 JS 값 보존)
function braid(s, t, w) {
  let c = [t & 255, (t >>> 8) & 255, (t >>> 16) & 255, (t >>> 24) & 255], k = 0, o, i, a, b, x, y;
  for (; k < w.length; k++) {
    o = w[k]; i = o < 0 ? ~o : o;
    if (i + 1 < s.length) { x = s[i]; s[i] = s[i + 1]; s[i + 1] = x; }
    a = i & 3; b = (i + 1) & 3; x = c[a]; y = c[b];
    if (o < 0) { c[a] = (171 * (y + 2 * x)) & 255; c[b] = x; }
    else { c[a] = y; c[b] = (3 * x - 2 * y) & 255; }
  }
  return [c[0], (c[1] << 8) | c[2]];
}
```

---

### 3.2 축 2 — JS 엔진의 어두운 구석 (ECMA-262 & V8 Semantics, 5종)

| ID | 메커니즘 | 악용하는 ECMA-262 표준 규약 | 예상 크기(min) | 핵심 기만 축 & 크로스 엔진 안전성 |
| :-: | :--- | :--- | :---: | :--- |
| **J-1** | **`Map.forEach` 라이브 재큐잉** | §24.1.3.6: `forEach` 콜백 중 `m.delete(k); m.set(k, v)` 수행 시 꼬리에 재삽입되어 **같은 `forEach` 호출 안에서 재방문**(FIFO 태그 머신). | **~220 B** | **LLM·정적 분석기가 `delete+set`을 dead no-op으로 오판.** test262 강제 규범(V8/SM/JSC 완전 동일), `slots`는 Map 값으로만 보관해 `-0` 정규화 무관. *(`fuel` 상한 필수)* |
| **J-2** | **`DataView` 비정렬 혼합 엔디언 + `Uint8ClampedArray` ALU** | §25.3 `DataView` 명시적 BE/LE 홀수 오프셋 오버랩 읽기 + §7.1.11 **`ToUint8Clamp`(ties-to-even 짝수 반올림·포화)** + `copyWithin`. | ~340 B | **#5 `NaN`-boxing의 안전한 대체재.** 2진 유리수(`/256`, `*1.5`, `+128.5`)만 써서 부동소수 오차·호스트 엔디언 누출 0. LLM이 `ToUint8Clamp(2.5)=2`를 `Math.round(2.5)=3`으로 오판. |
| **J-3** | **`Array.concat` 반복 테이프** | §23.1.3.1: 동일 객체 `tape`를 `steps`번 `concat`할 때 매번 `@@isConcatSpreadable` → 동적 `length(0\|1)` → `tape[0]`을 좌→우 재평가. | ~270 B | `Array.prototype.concat.apply([], Array(steps).fill(tape))` 1줄이 상태 전이+방출기 역할. *(초대형 프레임 시 JSC `apply` 인자 상한 대비 청크 호출)* |
| **J-4** | **`JSON.stringify` (`toJSON`+`replacer`) 트리 머신** | §25.5.2.1: `toJSON`→`replacer` 2단계 C++ 스택 핑퐁 + `undefined` 반환 가지치기(반환 문자열은 폐기). | ~310 B | 반환값을 버려 DCE·LLM이 "죽은 로깅"으로 오판. `slots`는 클로저 배열에서만 스왑해 `BigInt`/순환 참조 예외 0, 재귀 깊이 ≤ 2 고정. |
| **J-5** | **`Object.assign` 3계층 정렬 + 라이브 가지치기** | §10.1.11.1 `OrdinaryOwnPropertyKeys`(배열인덱스→문자열→Symbol) + §20.1.2.1 매 키 `[[Enumerable]]` 실시간 재확인. | ~360 B | 소스 순서 ≠ 실행 순서 + 앞선 getter의 `delete src.b`가 조건문 없는 분기 스킵. *(키 `< 2^32-1` 제한 필수)* |

```js
// [J-1] Map.forEach 라이브 재큐잉 스케치 (~220 B min, test262 규범·무루프 FIFO 회전)
function chaosMap(slots, ticket) {
  const m = new Map(), out = [];
  for (let i = 0; i < slots.length; i++) m.set(i, slots[i]);
  let s = ticket >>> 0, f = slots.length * 2 + (s & 7);
  let r = Math.imul(s ^ 0x811c9dc5, 0x01000193) >>> 0;
  m.forEach((v, k) => {
    s = Math.imul(s ^ (k + 1), 0x9e3779b1) >>> 0;
    m.delete(k);
    if (f > 0 && (s & 1)) { f--; m.set(k, v); } // 꼬리로 재큐잉 → 같은 forEach에서 재방문
    else { out.push(v); r = Math.imul(r ^ (k + (s >>> 24)), 0x01000193) >>> 0; }
  });
  return [out, (r >>> 16) & 0xff, r & 0xffff];
}
```

---

### 3.3 축 3 — LLM 인지 해킹 (Kerckhoffs-Aware Adversarial Cognition, 5종)

> 주석 프롬프트 인젝션이나 단순 변수명 치환은 미니파이어·정규화기에 즉시 무력화된다. 아래 5종은 **식별자가 1글자로 축약되고 공격자가 `vmify` 소스를 열람한 상태**에서도 프론티어 LLM(Tier 2)과 동적 AI 에이전트(Tier 3)의 인지·트레이스·어텐션 결함을 공략한다.

| ID | 기법명 | 공략하는 인지 결함 & 구현 원리 | Kerckhoffs 생존성 | 추가 크기 (min+gzip) |
| :-: | :--- | :--- | :---: | :---: |
| **C-1** | **비즈니스 로직–라우터 대수적 융합 (Kerckhoffs Judo)** | **"Chaos = 라우팅 배관이니 스킵/스텁 치환"** 휴리스틱 역이용. 경계 인접 비예외 순수 연산(`BIT_*`, `ADD_I32`, 비교 등)을 Chaos `acc` 갱신식에 대수적으로 얽어, 상위 비트는 `(nextNode, nextPc)`에 쓰고 하위 잔여치는 `slots[dst]`에 기록(라우트 비트에서는 군 역원으로 상쇄). | **최상** — Chaos를 단순 퍼뮤테이션 스텁으로 모킹하면 미관측 입력에서 조용한 오동작 발생. 비트-레벨 역방향 슬라이싱 강제. | +90~140 B (**원본 op 제거로 순증 ≈ 0**) |
| **C-2** | **경계 값-도메인 재인코딩 + 분기리스 다중 타깃 티켓** | **Tier 3 동적 스냅샷 덤프([THREAT_MODEL.md §4.1](./THREAT_MODEL.md)) 직접 방어.** (A) IR에서 `int32`/bool로 증명된 경계 슬롯에 노드별 아핀 바이어스 `δ_k` 적용(`slots_before[i]===slots_after[j]` 값 매칭 0%, 수신 노드 B에는 컴파일 타임 상수 폴딩). (B) 조건 분기를 단일 `MESH_JUMP(ticket)`로 승격해 조건 슬롯(`0\|1`)에 따라 분기리스로 다중 `(node, pc, π)` 분기. | **매우 높음** — 단일 스냅샷으로 `π`/`δ` 분리 불가($O(S)$ 차등 퍼징 강제), 1:1 티켓 CFG 캐싱 붕괴. | +60~100 B + 희소 데이터 |
| **C-3** | **비국소 교차-풀 위빙 (Polyglot Byte-Reuse)** | 청크 분절 조기 종결 환각 & 장거리 어텐션 희석. 번들에 이미 존재하는 상수 풀·opcode LUT·`INV-C1` 다이제스트 3~4곳에서 시드별 스트라이드 오프셋으로 바이트를 빌려 최소 `patchByte`와 결합(Zero-Decoy). | 중~높음 — 단일 청크로 단 1개 간선도 해석 불가, 에이전트 원거리 툴콜·컨텍스트 오염 유발. | +100~140 B |
| **C-4** | **근사 표준 알고리즘 사전지식 납치** | 거짓 친숙도 환각 & 기호 실행 단축 편향. XTEA/Fisher-Yates 골격에 시드별 1~2비트 비가환 변이 마스크(`pertMask`)를 주입하고, 컴파일러가 순방향 실행 결과에 맞춰 보정 상수를 역산. | 중 — Tier 2 단축 추론 붕괴·CoT 드리프트 유발. *(Tier 3 구체 실행에 약하므로 C-1/C-2와 결합 필수)* | +80~150 B |
| **C-5** | **균질 `N`-스텝 트레이스 지문 & 최종-스텝 위상 붕괴** | Tier 3 트레이스 자동 압축 맹점. 모든 경계의 순열과 `acc`를 동일 고정 길이 `N`-스텝 비가환·분기리스 분해로 통일하고, `0..N-2` 스텝은 목적지와 무상관이다가 최종 스텝 `N-1`에서만 목적지 출현. | 중 — 단독 시 입출력 훅 우회 가능 → **C-1·C-2와 결합 시 "안 보면 의미 상실, 보면 트레이스 폭증" 진퇴양난 완성.** | +70~110 B |

---

## 4. 권장 3계층 조합 로드맵 (참고안)

> 확정 시 [ADR-0005](./adr/0005-role-archetypes-and-chaos-canopy.md)에 정식 편입한다.

1. **`M2.3` (Chaos Canopy v1 — 물리 엔진 ~600~850 B min+gzip)**
   - **`balanced` 1-hop 후보**: **`BraidQuandle-VM` (`E-1`)** (Int32 초고속·무테이블) + **`Map.forEach` 라이브 재큐잉 (`J-1`)** (~220 B, `delete+set` no-op 착시)
   - **`hardened` 1~3-hop 추가 후보 (택 2)**: **`DataView+Uint8Clamped` ALU (`J-2`)** + **`제너레이터 탁구` (#10)** 또는 **`2D 그리드 PC` (#2)** 또는 **`CombinatorSpine` (`E-5`)**
   - **경량 인지 계층 동시 탑재**: **분기리스 다중 타깃 티켓 (`C-2` Part B)** + **비국소 교차-풀 위빙 (`C-3`)**
2. **Phase 3 심화 (`G-3`)**
   - **비즈니스 로직–라우터 대수적 융합 (`C-1`, Kerckhoffs Judo)** — 순증 크기 ≈ 0, 배관 스킵 원천 차단
   - **경계 `int32` 값-도메인 아핀 재인코딩 (`C-2` Part A)** — Tier 3 입출력 스냅샷 값-매칭 직접 무력화
   - **균질 `N`-스텝 트레이스 (`C-5`)** + **지역 버퍼 자가 포식 (#4)** + **1회용 `Proxy` (#1)** + **의미론적 위장 외피 (#6)**
