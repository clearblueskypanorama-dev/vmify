# ADR-0005: 역할 특화 마이크로-VM 아키타입, 혼돈의 수풀(Chaos Canopy), 동적 노드 풀 및 2단계 서버 합성 API

- **상태**: 채택 (Accepted, Round 3 `P2-1`~`P2-11` 및 Round 4 `P2-12`~`P2-27`/`D6`~`D11` 반영)
- **날짜**: 2026-12-02 (2026-12-03 `M2.3` 확정 개정)
- **관련 문서**: [SPEC.md](../SPEC.md), [IR.md](../IR.md), [RUNTIME_CONTRACT.md](../RUNTIME_CONTRACT.md), [THREAT_MODEL.md](../THREAT_MODEL.md), [BENCH_GATES.md](../BENCH_GATES.md), [CHAOS_CANOPY_IDEAS.md](../CHAOS_CANOPY_IDEAS.md), [ADR-0001](./0001-node-cache-key-invariant.md), [ADR-0002](./0002-mvp-backend-topology.md), [2026-12-02-phase2-design.md](../reviews/2026-12-02-phase2-design.md), [2026-12-03-m23-design.md](../reviews/2026-12-03-m23-design.md)

---

## 배경

Phase 1(`G-1`) 완료 이후 Phase 2(수평 이종 메쉬) 상세 설계를 검토하면서 기존 초안의 세 가지 구조적 한계가 드러났다:

1. **고정 노드 수(2~3개)와 단순 Hot/Cold 이분법의 한계**:
   - 물리 `switch` 실행기를 20~30개 복제하면 고정 번들 크기가 20~40KB로 폭증해 크기 예산(`fast ≤ 5KB`, `balanced 5~10KB`)을 초과한다.
   - 반대로 고정 2~3개 노드와 단순 Hot/Cold 이분법만으로는 대규모 로직의 컨텍스트 파편화가 부족하며, 각 도메인(수치 연산·객체 조작·제어/호출·비동기)에 특화된 최적화와 난독화 전략을 적용하기 어렵다.
2. **단순·최적화 템플릿의 LLM 가독성 역설**:
   - Phase 1의 깔끔한 레지스터 `switch` 템플릿(`s[c[pc+1]] = (s[c[pc+2]] + s[c[pc+3]]) | 0`)은 V8 속도에는 유리하지만, 교과서적 패턴에 특화된 LLM이 1초 만에 opcode 의미표를 역산할 수 있다.
3. **클라이언트 `new Function`(Lv.2)의 CSP 제약 vs 진정한 다형성**:
   - 클라이언트 `new Function`은 엄격 CSP에서 차단되지만, 서버/엣지 측에서 사전 컴파일된 IR로부터 세션/시간 버킷마다 JS를 빠르게 재합성해 외부 스크립트/ESM으로 서빙하면 **엄격 CSP 통과 + V8 TurboFan 최고 속도 + 세션 단위 진정한 다형성**을 동시에 달성할 수 있다.

---

## 결정

### 1. Hot/Cold 이분법 → 프리셋 유도 역할 특화 아키타입 엔진 (Role-Specialized Micro-VM Archetypes)

블록을 단순 실행 빈도가 아니라 **연산 도메인(역할)**과 루프 응집도로 분류해 최대 4종 전문 아키타입 엔진에 배정한다. 단, 4종을 고정 번들링하면 `fast ≤ 5KB` 예산과 충돌하므로(`P2-5`, Phase 1 기준선 `gzip 1,805 B`), **포함 엔진 구성은 프리셋 + IR 트리셰이킹에서 유도**한다. 아래 표는 역할 요약이며, **`OPS` 89개 + `IrOp` 전용 4개 + `IrTerminator` 7종의 서로소 완전 분할표**(`M2.0` `MESH_JUMP`, `M2.3` `CHAOS_JUMP`가 `OPS`로 하강해 교집합 6종, 합계 94)는 [IR.md](../IR.md) §4.8을 정규 기준으로 삼는다(`P2-10`).

| 아키타입 | 담당 연산 요약 (정규 분할표: [IR.md §4.8](../IR.md)) | 성능/구조 최적화 차원 | AI 분석 저항성 차원 | 프리셋별 포함 (`balanced` / `hardened`) |
| :--- | :--- | :--- | :--- | :--- |
| **`compute`** | 상수·이동·산술/정수·비트·비교·단항·`LEN`/`LOAD_IDX`·융합 슈퍼오퍼·로컬 분기 (`JMP`/`JMP_IF_FALSE`) | 초소형 레지스터 `switch`, `loopDepth >= 1` 응집, V8 Smi/Int32 친화 | **비균일 피연산자 순서** + **비정형 융합 매크로-op** (속도 상승과 정적 가독성 파괴 동시 달성) | `balanced` / `hardened` |
| **`data`** | 객체/배열 리터럴·프로퍼티(`GET`/`SET`/`DEL_PROP`/`IN`)·`SPREAD`/`REST`·`NEW_REGEXP` | 프로퍼티/배열 접근 특화 (**Phase 2.5 `StackBackend` 자연 편입 대상**) | **키 블라인딩 스트림**(문자열·프로퍼티 키 언블라인딩 + 정/역방향 바이트코드 스트림) | `balanced` / `hardened` (미사용 시 제거) |
| **`control`** | `CALL*`, `NEW`, `MAKE_FUNCTION`/`MAKE_CLOSURE`, `CELL_*`, `MAKE_CLASS`, `*SUPER*`, 전역 해석(`LOAD`/`STORE`/`TYPEOF_GLOBAL`), TDZ/컨텍스트, 이터레이터 close 검사(`REQUIRE_OBJECT`), `MESH_JUMP`/`RET`/`THROW`/`END_FINALLY` | 가상 프레임 push/pop·스코프/전역·예외 언와인드 전담 | **CSP-Safe 핸들러 컴포저** (정적 `switch` 제거, `H(n, epoch)` 기반 동적 핸들러 테이블 조립) | `balanced` / `hardened` (미사용 시 제거) |
| **`async`** | `AWAIT` | 동기 엔진에서 Promise/정지 상태 완전 격리 (`INV-T1` 보장 + 동기 번들 크기 0 증가) | Phase 4 **비동기 메쉬 호핑** (`INV-T3`) | `hardened` 기본 포함 (`isAsync` 부재 시 트리셰이킹) |

- **프리셋별 엔진·혼돈 요약 (`P2-5`, `P2-10`)**:
  - `fast`: **단일 통합 레지스터 엔진(사용 opcode 전부를 단일 `switch`에 트리셰이킹, Phase 1 `gzip 1,805 B` 기준선과 정합)** + `0-hop` (최소 크기·최대 속도; `isAsync` 존재 시 최소 비동기 브릿지만 포함)
  - `balanced`: `compute` + `data` + `control` (미사용 아키타입 제거, `isAsync` 존재 시 최소 비동기 브릿지만 트리셰이킹) + 경계 `1-hop`
  - `hardened`: 4종 (`async` 기본 포함, `isAsync` 부재 시 트리셰이킹) + `1~3-hop`
- **Superset 핸들러 포함 규칙 (`P2-10`, `P2-11`)**:
  - [IR.md](../IR.md) §4.8의 1:1 아키타입 매핑은 **기본 배정 힌트**다. **각 노드 엔진은 배정된 블록이 실제 사용하는 opcode 핸들러를 반드시 포함한다(superset은 의무다).** 이는 핫 루프(`loopDepth >= 1`, 예: `for (...) { s = (s + obj.x) | 0 }`)·edge-closed region 응집뿐 아니라, 동기 코드가 `async` 소속 opcode를 쓰는 경우처럼 기본 배정이 어긋나는 경우도 흡수한다. §4.8은 엔진 내용의 상한이 아니다.
  - 따라서 **트리셰이킹 단위는 아키타입이 아니라 `(아키타입, 실제 사용 opcode)` 쌍**이다. 이를 통해 핫 루프 내 `MESH_JUMP` 금지(`G-1` 속도 보존)와 `P2-1` edge-closed region 제약을 동시에 만족한다.
  - **`M2.2` 착수 조건**: `packages/core/test/`에 `OPS` 전 키와 `IrTerminator['op']` 전건이 정확히 하나의 아키타입에 배정되었는지 검사하는 커버리지 테스트를 둔다.
- **명칭 통일 규칙 (`P2-8`)**: `Lv.1`(동적 팩토리) / `Lv.2`(`new Function` Opt-in) / `Lv.3`(불변 지문 체인)은 **동적 인스턴스화 단계**([SPEC.md](../SPEC.md) §1)에만 사용하고, 초안의 `Lv.A/B/C` 라벨은 폐기한다. 본 문서의 기법은 설명적 명칭(**핸들러 컴포저**, **키 블라인딩 스트림**, **2단계 서버 합성**)으로 통일한다.

---

### 2. 혼돈의 수풀(Chaos Canopy)과 망각적 전문화 VM(Oblivious Specialized VMs)

전문화 VM들이 숨어 있는 **“혼돈의 수풀(Chaos Canopy)”**을 서비스 메쉬의 **투명 사이드카(Transparent Sidecar)** 패턴으로 도입한다.

```text
[전문화 VM A (슬롯 배치 π_A)]
       │  CHAOS_JUMP(edgeId, salt16)  ← A는 targetNode/targetPc/π_B/혼돈 엔진을 모름
       ▼
[트램펄린 라우터] ──▶ [혼돈 VM hop 1 (BraidQuandle / MapQueue)] ──▶ [hop 2~3 (GenPingPong 등, hardened)]
       │  (π_B로 재배치된 슬롯 + 동적 산출된 targetNode/targetPc)
       ▼
[전문화 VM B (슬롯 배치 π_B)]          ← B도 혼돈 VM의 존재를 모름 (k≥1은 y 테이블 미보유)
```

1. **전문화 VM의 비인지(Obliviousness)**:
   - 전문화 VM(`compute`/`data`/`control`/`async`)은 혼돈 VM의 존재, 목적지 `(targetNode, targetPc)`, 상대 슬롯 배치 `π_B`를 알지 못하며, 혼돈 활성 시 블록 전환에 오직 불투명 경계 명령 `CHAOS_JUMP(edgeId, salt16)`만 트램펄린 라우터로 넘긴다(`MESH_JUMP(targetNode, targetPc)`는 `M2.0`/`M2.2` 호환 및 비혼돈 단위 테스트 경로로 유지).
2. **자동 데드 코드 제거(DCE)·정적 슬라이싱 저항 — 실제 연산 참여 (`P2-20`)**:
   - 혼돈 VM은 무의미한 더미 연산이 아니라 프로그램 정합성에 필수적인 실제 작업을 수행한다:
     - **노드 간 물리 슬롯 배치 브릿지 (`π_A → π_B`)**: 전문화 VM A와 B가 서로 다른 물리 슬롯 퍼뮤테이션 `π_A`, `π_B`를 사용할 때, 중간 혼돈 VM이 `frame.slots`를 `π_A`에서 `π_B`로 변환한다. 혼돈 활성 시 비진입 노드(`k ≥ 1`)의 평문 `y`(`permutation[]`) 테이블을 번들에서 생략해 평문 `π_k` 노출을 없애며(크기 절감이 아닌 난독화 목적, `D11`), 혼돈 VM을 제거·우회하면 B가 잘못된 슬롯을 읽어 즉시 오작동한다.
     - **다음 목적지 동적 산출 (Zero Target Table, `D8`/`D9`)**: `ticket`과 `salt16`(forward 입력) 및 슬롯 전이 과정에서 파생된 상태로부터 실제 32비트 라우트 `(targetNode << 16) | targetPc`를 계산해 정적 CFG 간선을 은닉한다. 예컨대 `BraidQuandle-VM`의 순수 브레이드 `σ_g²` 쌍은 `slots[]`에는 항등이지만 콴들 4-레인 상태를 변환(`3² = 9 ≢ 1 mod 256`)하므로, 이 쌍을 삭제하면 목적지 산출이 즉시 깨진다. *(Kerckhoffs 한계: `ticket`·`prog`와 엔진 코드가 번들에 정적으로 존재하므로 오프라인 에뮬레이션으로는 목적지 복원이 가능하다 — [THREAT_MODEL.md](../THREAT_MODEL.md) §4.1.)*
     - **경계 순수 연산 납치 (Phase 3 확장)**: 전문화 블록 경계의 비예외 순수 연산(상수 유도, 정수/비트/비교)을 혼돈 VM으로 흡수한다([CHAOS_CANOPY_IDEAS.md](../CHAOS_CANOPY_IDEAS.md) `C-1`~`C-3`).
3. **비상식적 초소형 ISA — `M2.3` v1 3-엔진 포트폴리오 (`M2.3` 구현 완료)**:
   - LLM의 사전학습 편향(표준 Register/Stack VM)을 깨고 `INV-T1`(100% 동기)·`P2-3`(교차 1회용 무상태)·CSP-Safe·`SlotFile` 종류별 허용 값 보존을 모두 만족하는 초소형 엔진 3종을 단일 TS 소스(`packages/core/src/runtime/chaos/`, `D7`)와 emitter 고정 벡터 패리티로 조합한다(미사용 엔진은 트리셰이킹):
     - **Engine `0` — `BraidQuandle-VM` (`balanced` 기본 + `hardened`, `N ≤ 128`, ~280 B min)**: Artin 브레이드 단어(`Int8`: `o >= 0` → `σ_g`, `o < 0` → `σ_g⁻¹`)로 `slots[]` 인접 스왑을 수행하는 동시에, 4-레인 가역 Alexander Quandle(`(Z/256)^4` 위 전단사, `3` / 역원 `171`, `D8` 증명: [IR.md](../IR.md) §4.12-3) 상태를 얽어 실행한다. 컴파일러는 `π_A → π_B` 인접 전치 분해에 시드 기반 순수 브레이드 `σ_g²`와 Reidemeister III 재작성을 주입한 뒤, 목표 `out32`에서 **역방향** 실행해 유일한 32비트 `ticket`을 합성한다.
     - **Engine `1` — `MapQueue-VM` (`balanced` + `hardened`, `N ≤ 361`, ~220 B min)**: standalone IIFE 및 `runVm`의 `runtime/chaos/` 모듈 초기화 시 캡처한 `Map`/`Map.prototype.{forEach,delete,set}`(`.call` 호출, `P2-18`)의 순회 중 꼬리 재삽입 규범을 단일 유한 상한(`bitCount ≤ N(N+1)/2 ≤ 65535`, `P2-24`) FIFO 태그 시스템으로 사용한다. `(k, step)`만으로 FNV-1a 해시 `h`를 접고 `out32 = (h ^ s0) >>> 0`으로 출력해 순환 의존 없이 `ticket`을 역산한다(`P2-22`).
     - **Engine `2` — `GenPingPong-VM` (`hardened` 2~3-hop 전용, `N ≤ 256`, ~260 B min, `P2-25`)**: 100% 동기 `function*` 2-제너레이터 코루틴 탁구(`gA` 2바이트 스왑 쌍 `(i, j)` 전이 ↔ `gB` `(i, j, t)` FNV-1a 누산, Promise/마이크로태스크 0건)로 `out32 = (h ^ s0) >>> 0`을 산출하고 `ticket`을 역산한다. 단방향 비순환 fallback 체인은 `Engine 2 (N ≤ 256) → Engine 0 (N ≤ 128) → Engine 1 (N ≤ 361, Map 캡처 성공) → 함수 단위 비혼돈(MESH_JUMP + 전체 y)`으로 고정한다(`P2-24`). 강등된 홉은 동일 `π_A → π_B`·목표 `out32`를 유지한 채 새 엔진의 `prog`/`ticket`을 재합성하며, 이후 홉의 `salt`는 그 `out32`로 유지된다.
     - **Phase 3 확장 후보**([CHAOS_CANOPY_IDEAS.md](../CHAOS_CANOPY_IDEAS.md)): `OISC/SUBLEQ`, `ClampView-VM`, `CombinatorSpine-VM`, 경계 순수 연산 대수적 결합(`C-1`), int32 값 도메인 재인코딩(`C-2`), 크로스풀 위빙(`C-3`).
4. **불변식·성능·프리셋 상한**:
   - **실행 간 상태 보유 금지 (`P2-3`)**: 혼돈 VM의 내부 상태(브레이드 콴들 레인 `c[0..3]`, 임시 `Map` 큐, 지역 `function*` 제너레이터 인스턴스)는 **경계 교차 1회용(ephemeral)**으로 한정한다. 진입 시 `s0 = (ticket ^ Math.imul((salt ^ 0xa5a5) | 1, 0x9e3779b1)) >>> 0`에서 초기 상태를 결정적으로 유도하고, `out32`(트램펄린에서 유효 범위 마스킹)와 동일 `SlotFile` 종류로 재배치된 슬롯을 반환한 뒤 즉시 폐기한다.
   - **비예외 순수 연산 한정**: 혼돈 VM은 예외를 던지지 않는 순수 연산·라우팅만 수행하며, 변조/이식된 입력에서도 범위 마스킹으로 크래시 없이 동작해 `INV-T2`(예외/`finally`) 및 JS 타입 강제변환 시맨틱을 깨뜨리지 않는다.
   - **핫 루프 배제**: `loopDepth >= 1` 루프 내부에는 절대 진입하지 않고 노드 간 경계·Cold 분기·함수 경계에만 배치해 `G-1` 핫 루프 속도 손실을 `0`으로 유지한다.
   - **`INV-C1` / `INV-T1` 준수**: 혼돈 엣지 메타데이터(`engine`, `ticket`, `prog`)는 `runtime/integrity.ts`의 노드 0 이전 초기 다이제스트 시드에 혼합되며(`chaos` 부재 시 v2와 바이트 동일), 모든 혼돈 엔진(`GenPingPong-VM` 포함)은 동기 트램펄린 내에서만 실행된다.
   - **프리셋 정책 (`D6`, `D10`, `D11`)**: `chaos`는 public 옵션이 아니라 프리셋 유도 내부 플래그다 — `fast` 비활성(0-hop, 단일 `π_fn` 공유, `M2.1b`/`M2.2`와 golden hash 동일) / `balanced` 경계 1-hop(`BraidQuandle-VM` 기본 + `MapQueue-VM`) / `hardened` 1~3-hop 체인(`BraidQuandle` / `MapQueue` / `GenPingPong`, 중간 홉 `out32`를 다음 홉 `salt`로 연쇄 전달). 함수 단위 혼돈 바이트 예산 초과 시 `3-hop → 1-hop → 함수 단위 비혼돈(MESH_JUMP + 전체 y)`으로 결정적 축소한다.
5. **`M2.3` 확정 계약 및 후속 단계 분리**:
   - **비진입 노드 `y` 생략 (`D11`, `P2-17`)**: 혼돈 활성 함수에서 파티셔닝 후 `catchNode !== nodeIndex` post-condition을 검증한 뒤, 진입 노드 `nodes[0].y`만 유지하고 `k ≥ 1`의 `y`를 생략한다(1-hop 우선 적용·측정 후 3-hop 확대). 교차 `catch`가 존재하거나 `pc > 0xffff`이면 함수 단위로 비혼돈/단일 노드 fallback한다.
   - **독립 서브시드 (`P2-6`, `P2-18`)**: `edgeId`는 점프 사이트당 1개씩 `(sourceNodeIndex ASC, blockId ASC)`로 결정적 정렬하고, 각 엣지는 `deriveSubSeed(seed, 'chaos:' + fnId + ':' + edgeId)`를 사용해 `pi:` 및 `pack` 서브시드와 독립된 PRNG 스트림을 유지한다.
   - **상세 계약 정본**: 전이표·역함수·전단사 증명, `Op.CHAOS_JUMP`(id 88), 와이어 포맷 v3(`FLAG_CHAOS = 16`), `INV-C1` 공식, 5축 검증 게이트는 [IR.md](../IR.md) §4.12 및 [RUNTIME_CONTRACT.md](../RUNTIME_CONTRACT.md) §6을 정규 계약으로 삼는다.
   - **후속 범위 분리 (`P2-21`)**: 노드별 ISA opcode 치환 LUT 및 아키타입별 셸 차별화(`data` 키 블라인딩 스트림, `control` 핸들러 컴포저)는 `M2.3` 범위에서 제외하며, `M2.4`(`NodePool`) 착수 전 별도 결정으로 범위를 확정한다.

---

### 3. 물리 템플릿(소수) × 동적 논리 노드 풀(`NodePool`, 다수·가변)

- **물리 템플릿과 논리 노드의 분리 (`P2-4`)**:
  - 번들에 포함되는 물리 엔진 코드(전문화 아키타입 + 혼돈 마이크로 엔진)는 소수로 유지한다. **동일 아키타입 내 논리 노드 간 코드 차이는 금지하고, 차이는 데이터(`π_k`, opcode 치환표, 암호화 슬라이스)로 한정한다.** 이 규칙이 `switch` 복제로 인한 20~40KB 팽창을 막는 실질적 가드레일이다.
  - 논리 메쉬 노드 수 `K`는 프리셋별 범위(`fast`: **1~2**, `balanced`: `4~16`, `hardened`: `8~32+`)를 따른다. **`nodeCount` 상한 옵션을 먼저 노출**하고, 코드 크기 비례 자동 결정식은 M2 실측 근거와 함께 확정한다.
- **스폰 시점 1회 복호화 (`M2.4` 구현 완료, `D12`~`D14` = `(a)`)**:
  - `M2.4`는 **`code-only` 노드 실링**(`node.code` 워드 스트림 XOR, 선행 `INV-C1` 다이제스트 체인 키 기반 `O(1)` 지연 스폰)과 **`NodePool` 수명 관리**에 집중한다. `consts`·`permutation`은 평문으로 남으며, 노드별 ISA opcode 치환 LUT·`data` 키 블라인딩·`control` 핸들러 컴포저는 `D12` 결정에 따라 별도 후속 단계로 분리한다.
  - `INV-C1` 다이제스트(`_vf`)는 실링된 암호문 `node.code` 위에서 계산하며, `NodePool.acquire`는 항상 새 `Uint16Array`로 비파괴 복호화하므로 핫 루프 명령당 오버헤드 `0`과 재검증·재스폰 안정성을 동시에 유지한다([IR.md](../IR.md) §4.13).
- **런타임 동적 활성 노드 수 변화 (`NodePool`) 및 노드 Pin (`P2-2`)**:
  - 모듈 기동 시 활성 노드 수 = `0`. 실행 경로가 해당 노드에 진입할 때만 수요 기반 지연 스폰하므로, 미방문/퇴거된 Cold 노드의 바이트코드(`node.code`) 평문은 RAM에 상주하지 않는다.
  - 에폭 수명(`epoch.refCount`)과 별개로 `NodePool` 엔트리는 **노드 단위 `pins: number`**를 유지한다(진입 시 `pins++`, 타 노드 전이 시 `acquire(target) → 커서 교체 → release(prev)` 원자적 실행, 자기 점프 `target === prev` 시 `acquire`/`release` 생략, 반환·예외·비동기 폐기 `releaseExecution` 시 일괄 `pins--`, `await` 정지 중 유지).
  - `maxResidentNodes`는 상시 스래싱을 막기 위해 `max(2, 기본 K)` 이상(`fast` 비활성 / `balanced` `4` / `hardened` `4`, `D13`)으로 두며, 기본 `K`는 아키타입 수(`3`/`4`, `D14`)를 유지한다. 상한 초과 시 **`pins === 0`인 유휴 노드만** `fill(0)` Wipe 후 LRU 퇴거한다(모든 상주 노드가 `pins > 0`이면 soft-cap 일시 초과 허용). `perCallDecode` 호출 키는 `CallFrame`에만 저장되므로 노드 퇴거와 무관하다([RUNTIME_CONTRACT.md](../RUNTIME_CONTRACT.md) §2.4).

---

### 4. 2단계 컴파일 및 서버 합성 API (`prepareIR` / `synthesizeFromIR`)

- `@vmify/core`의 컴파일 파이프라인을 두 개의 1급 공개 API로 분리한다:
  1. **`prepareIR(code, options) → PreparedModule`** (빌드 타임 1회 수행, `schemaVersion: 1` 포함 순수 JSON 직렬화 가능): AST 파싱·스코프 분석·IR Lowering·선택적 타겟 메타데이터 추출. 스코프 부모 순환 참조 등 비직렬화 객체는 포함하지 않는다.
  2. **`synthesizeFromIR(prepared, options) → ObfuscateResult`** (시드당 ~1~3ms 고속 재합성): Role-Aware 메쉬 분할, 슬롯/ISA/피연산자 셔플, 혼돈 수풀 생성, `INV-C1` DAG 체인, 패킹, CSP-Safe JS 출력.
- `obfuscate(code, options)`는 `synthesizeFromIR(prepareIR(code, options), options)`의 합성이다.
- **결정성 계약 및 옵션 분담 (`P2-6`)**:
  - **패스별 독립 서브시드**: 모든 합성 패스는 `deriveSubSeed(seed, passName)`으로 독립 PRNG 스트림을 유도한다. 추후 패스를 추가해도 기존 패스의 스트림이 밀리지 않아 2시드 해밍 거리·비중복률 과거 측정치와 비교 가능성을 보존한다.
  - **직렬화 왕복 검증**: `M2.1`에서 `JSON.parse(JSON.stringify(prepared))` 왕복 후 `synthesizeFromIR` 출력의 **바이트 동일성**을 테스트로 고정한다.
  - **옵션 분담표**:

    | 단계 | 소유 옵션 |
    | :--- | :--- |
    | `prepareIR` | `sourceType`, `mode` (`selective`/`full`), `selector`, `maxCallDepth` |
    | `synthesizeFromIR` | `seed`, `preset`, `nodeCount`, `preserveMetadata`, `packaging` |

  - **`PreparedModule` 스키마 (`schemaVersion: 2`, `M2.5` 확정 `D15`)**: `{ schemaVersion, sourceType, mode, source, runtimeInsertOffset, runtimeFnName, module, targets[], maxCallDepth }`. `targets[].capturedOuter`는 `{ name: string; assignable: boolean }[]`만 저장하며(`kind` 등 예약 필드 미포함, `name` 오름차순 정렬로 JSON 결정성 유지), `runtimeFnName`은 `prepareIR`가 `ScopeGraph`에서 최상위·타깃 감싸는 스코프 충돌을 피해 1회 결정한다(`A3`). Pre-1.0 단일 스키마 정책에 따라 `schemaVersion: 1` 입력은 `RangeError`로 거부한다. `module`/`targets[].module`의 상수는 JSON-safe 태그로 인코딩하며, `number.value`는 문자열로 `NaN`/`Infinity`/`-Infinity`/`-0`을 보존한다. `prepareIR`는 AST/`ScopeGraph`를 저장하지 않고, `synthesizeFromIR`는 **JSON 왕복본에서도 동일 바이트**를 낸다. 구현은 `packages/core/src/prepared.ts`이며 `obfuscate = synthesizeFromIR(prepareIR(...))`다.
  - **`M2.2`~`M2.5` `K` 결정 (`D2`/`D14`/`D16`)**: `balanced`/`hardened`는 region 우선 아키타입 파티셔너(`mesh/regions.ts`), 아키타입별 엔진(`VmNodeCode.engine`), 노드별 `π_k`(`mesh/permute.ts`), `INV-C1` 체인(`runtime/integrity.ts`)을 사용한다. **기본 `K`는 존재하는 아키타입 수(`balanced` 3, `hardened` 4)**로 유지하고, `nodeCount` 상한(`balanced` 16, `hardened` 32)으로 옵트인 확장한다(`D16`). 기본 설정(`K ≤ maxResidentNodes 4`)에서는 LRU 퇴거가 발생하지 않으므로 **기본 프리셋의 Cold 노드 비상주 보장은 미방문 노드에 한정**되며, LRU 경로는 `nodeCount = 8..12` 테스트를 CI 필수로 고정한다. `fast`는 단일 통합 엔진·literal 바이트를 그대로 유지한다.

- **운용 제약 (`INV-T1`)**: 2단계 서버/엣지 합성은 엄격 CSP(`script-src 'self'`/`'nonce-...'`)를 100% 통과하며 V8 풀스피드를 유지한다. 단, HTTP 로드(`import()`/`<script>`)는 비동기이므로 **동기 함수는 세션 초기 번들 서빙 또는 백그라운드 프리페치**로만 갱신하고, 실행 중 온디맨드 페치는 `async` 함수(`await` 이후)에만 허용한다.

---

### 5. 양방향 외부 네이티브 클로저 (`env` 라이브 Getter/Setter 브릿지, `M2.5` 설계 확정)

- 선택적 가상화(`"use vmify"`)에서 외부 네이티브 `let`/`var`를 읽고 쓰는 경우, 바깥 네이티브 코드를 AST 리라이트하는 대신 스텁이 **`Object.defineProperties(Object.create(null), { x: { get: () => x, set: (__v) => { x = __v; }, enumerable: true, configurable: false } })`** 라이브 브릿지를 `env`로 전달한다(`A2`, 화살표 접근자로 외부 `arguments` 자기 섀도잉 차단). `const`·`import`·strict `arguments`·`function-name`·`class` 내부 이름(`scope.kind === 'class'`)은 getter 전용(`assignable: false`)이며, 쓰기는 strict 여부와 무관하게 `TypeError("Assignment to constant variable.")`다(`A6`).
- **경계 규칙 (`P2-9`, `A1`~`A5`)**: `env`는 `ScopeGraph`가 확정한 **외부 렉시컬 바인딩 전용**이며, 미해결 식별자는 전역/샌드박스 경로를 유지한다(`ReferenceError`, `typeof undeclared === "undefined"`, 외부 TDZ `ReferenceError` 보존). strict ESM에서 외부 `arguments`·`this`는 거부하지 않고 불투명 읽기 전용 값으로 전달하며, `arguments`를 캡처하는 화살표 타깃은 `const __vmify_factory = () => (${stripped})` 형태로 lowering한다(`A1`). 외부 `var` 재선언 충돌·타깃 범위를 감싸는 `with`·타깃 서브트리의 직접 `eval`은 명시적 미지원으로 거부한다. 스텁은 캡처 지점에서 인플레이스 생성하고(`A4`), `STUB_LOCAL_RESERVED`(스텁 로컬)와 `TOP_LEVEL_RUNTIME_BINDINGS`(`__vmify_run`, `prepareIR`가 최상위·감싸는 스코프 충돌 시 결정적 접미사를 `PreparedModule.runtimeFnName`에 확정)를 분리해 이름 충돌을 회피한다(`A3`, [IR.md](../IR.md) §4.4·§4.14). 계약 범위는 ESM/`"use strict"`다.
- 바깥 네이티브 코드의 성능 손실과 리라이트 리스크가 `0`이며, ESM `export let` live binding과 네이티브 `for (let)` 반복 바인딩을 자동으로 보존한다.

---

### 6. 경계 재작성 규칙 및 단계적 구현 순서 (`P2-1`)

- 함수당 단일 코드 버퍼 전제를 다중 노드 슬라이스로 전환할 때의 **edge-closed region 분할과 블록 참조 5종 재작성 규칙**(`JMP`/`JMP_IF_FALSE`, `ExceptionEntry`, `finally` 완료 스택, `AWAIT`, `CALL` 반환 시 `(nodeId, pc)` 복원)은 [IR.md](../IR.md) §4.7을 정규 계약으로 삼는다.
- 가장 큰 두 위험(`P2-1` 메쉬 배선, `P2-3` 혼돈 수풀)을 격리하기 위해 Phase 2 구현은 `M2.0`(2노드 메쉬 배선·교차 코퍼스) → `M2.1`(패커·크기 게이트·`PreparedModule`) → `M2.2`(아키타입·`π_k`·브릿지) → `M2.3`(Chaos Canopy v1) → `M2.4`(`NodePool` pin) → `M2.5`(`env` 브릿지·2단계 서버 경로; API 자체는 `M2.1c`) 순서로 진행한다([SPEC.md](../SPEC.md) §5).

---

## 결과 및 트레이드오프

- **장점**: 크기 예산과 `G-1` 핫 루프 속도를 지키면서도, 프리셋 유도 아키타입 + 가변 논리 노드 + 자동 DCE·슬라이싱 저항 무상태 혼돈 수풀 + 2단계 서버 합성 경로를 하나의 일관된 아키텍처로 통합한다.
- **한계 (Kerckhoffs 정직성)**: 동일 아키타입 내 노드 간 차이는 데이터로 한정되므로 정적 구조 다양성은 아키타입+혼돈 엔진 수에 비례한다. 또한 혼돈 수풀과 동적 노드 풀은 정적 LLM 분석·Tier 1/2 자동 복원·CFG 추출 비용을 크게 높이지만, 정적 오프라인 에뮬레이션으로 목적지를 복원하거나 동적 트레이서가 혼돈 진입 전후 `slots[]` 스냅샷을 블랙박스로 덤프하는 Tier 3 공격까지 단독으로 차단하지는 못한다. 이는 `INV-C1` 체인, Phase 3 MBA, 2단계 서버/엣지 세션 재합성과의 다층 방어로 보완한다([THREAT_MODEL.md](../THREAT_MODEL.md) §4.1).
