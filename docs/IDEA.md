# `vmify` — 원시 아이디어 & 컨셉 문서

> [!NOTE]
> 본 문서는 초기 브레인스토밍 및 유사 시스템 조사 기록(Archive)입니다.  
> 확정된 아키텍처, 불변식, 백엔드 구성(MVP Register×2 → Phase 2.5 Stack), 성능 기준선(`1.0× = 네이티브 JS`)은 상위 기준서인 [SPEC.md](./SPEC.md), [RUNTIME_CONTRACT.md](./RUNTIME_CONTRACT.md), [IR.md](./IR.md), [BENCH_GATES.md](./BENCH_GATES.md)를 따릅니다.

> **한 줄 요약**: 단일 JavaScript 코드를 다형성·변형성·비동기성·동적 인스턴스화를 갖춘 **빠르고 경량인 인프로세스(In-Process) 이종 VM 메쉬**로 컴파일하는 차세대 JS 난독화기.

---

## 1. 프로젝트 목표

1. **빠름 (Fast)**: 핫 루프와 일반 연산에서 V8(Maglev/TurboFan) 친화적 구조를 유지해 비난독화 네이티브 JS(`1.0×`) 대비 목표 배수 이내로 억제(세부 수치 및 실측 게이트는 [BENCH_GATES.md](./BENCH_GATES.md) 참고).
2. **경량 (Lightweight)**: 노드별 핸들러 Tree-Shaking과 공통 커널 최소화로 번들 크기 팽창 억제.
3. **고강도 분석 저항성**: 기존 정적/동적 디옵퍼스케이터뿐만 아니라 **LLM 정적 분석 및 동적 AI 리버싱 에이전트**에 대한 실질적 저항성 확보.
4. **그린필드 설계**: 기존 JS VM 난독화기의 한계(스택 기반 단일 VM, 단순 opcode 셔플, 무거운 런타임)를 넘어서는 컴파일러 IR 중심 아키텍처.

---

## 2. 유사 시스템 조사 요약 및 차별화 포인트

| 분류 | 대표 사례 | 특징 | 한계 / 시사점 |
| :--- | :--- | :--- | :--- |
| **오픈소스 JS JSVMP** | `jscvm`, `js-confuser-vm`, `jsvmp` 계열 | Babel/Acorn AST → 스택 기반 바이트코드, opcode 셔플, 일부 self-modifying | 대부분 스택 기반(느림), 단순 셔플 위주, 최신 JS 문법 커버리지 제한 |
| **상용 JS 보호기** | Obfuscator.io Pro, Jscrambler, Digital.ai, JSDefender | 레지스터 VM 옵션, 상태 의존 opcode, 선택적 함수 가상화, 안티-탬퍼 | 클로즈드 소스, 주로 단일 VM 또는 AST 레이어 중심 |
| **실전 안티봇 JSVMP** | Kasada, TikTok/Douyin, Cloudflare (`jsd`) | Kasada(고도 다형성), TikTok(~77 opcodes 스택 VM), Cloudflare(초경량/고속 최적화) | Cloudflare의 경량성, Kasada의 다형성 설계 참고 가치 높음 |
| **타 언어 레퍼런스** | **Tigress (C)**, **IronBrew / Luraph / Prometheus (Lua)** | **레지스터 VM + 슈퍼오퍼레이터 + 다중 변형 핸들러 + 동적 키스트림** | JS 동적 타입 생태계에 이식 가능한 가장 진보된 설계 이론 제공 |

### `vmify`의 핵심 차별화
기존 JS 난독화기가 **"단일 VM + 정적 ISA 셔플"**에 머무르는 반면, `vmify`는 **"컴파일러 IR 기반 수평 이종 VM 메쉬 + 파이버/비동기 인터리빙 + 체인형 동적 인스턴스화"**를 결합한다.

---

## 3. 핵심 메타포: JS → 마이크로서비스 메쉬 컴파일

`vmify`의 아키텍처는 **단일 모놀리식 JS 코드를 인프로세스 마이크로서비스 메쉬(Serverless Micro-VM Mesh)로 컴파일**하는 개념과 같다.

| 마이크로서비스 개념 | `vmify` VM 메쉬 대응 |
| :--- | :--- |
| **Polyglot 서비스** | **이종 ISA 노드** (레지스터 VM / 스택 VM / 하이브리드 VM 혼용) |
| **Bounded Context** | **역할 분할 ISA & 노드별 핸들러 Tree-Shaking** |
| **Event Bus / Async Messaging** | **협력적 파이버 스케줄러 & 경계 비동기 호핑** |
| **Serverless / Scale-to-Zero** | **지연 동적 인스턴스화 & 사용 후 Wipe (Ephemeral Node)** |
| **Zero-Trust / 세션 토큰** | **체인형 키 유도** (노드 간 정적 결합으로 재조립 비용 증가 — [INV-C1](./RUNTIME_CONTRACT.md)에 따라 단독 실행 차단은 보장하지 않음) |
| **분산 트레이싱 없는 디버깅 지옥** | **리버서 및 AI 분석가에게 의도적으로 강제하는 분석 장벽** |

### 반드시 피해야 할 마이크로서비스 안티패턴 (성능·경량 수호 원칙)
1. **나노서비스화 금지**: 핫 루프 내부를 과도하게 쪼개면 전환 비용으로 속도가 무너짐 → **Loop-Aware 파티셔닝**으로 핫 루프는 고속 레지스터 VM 하나에 응집.
2. **직렬화 비용 제거**: 노드 간 상태 복사 금지 → **프레임 배열 공유(Frame Sharing) + 컴파일 타임 슬롯 퍼뮤테이션**으로 복사 비용 0 달성.
3. **보일러플레이트 복제 금지**: 모든 노드에 전체 JS 명령어를 넣지 않음 → **노드별 Tree-Shaking**으로 배정된 블록에 필요한 핸들러만 생성.

---

## 4. 4대 핵심 기술 기둥 (Core Pillars)

### 기둥 ①: 수평적 독립 VM 메쉬 (Horizontal Heterogeneous VM Mesh)
- **수직 중첩(이중/삼중 VM)과의 차이**: 순수 수직 중첩은 오버헤드가 $O(k^n)$으로 폭발해 JS에서 실용성이 떨어짐. 수평 메쉬는 **$O(1)$ 계층 실행 속도**를 유지하면서도 노드 수만큼 리버싱 비용을 곱셈으로 증가시킴.
  - *(참고: 1회성 Cold-Path인 부트스트랩/키 유도 구간에 한해 비대칭 2계층 중첩을 추후 옵션으로 고려 가능)*
- **이종 노드 구성**:
  - `VM-A`: 고속 **레지스터 기반 ISA** + 슈퍼오퍼레이터 (핫 루프·산술·비트연산 전담)
  - `VM-B`: **스택 기반 ISA** + MBA/변형 핸들러 (객체·프로퍼티·함수 호출 등)
  - `VM-C`: **어큐뮬레이터/하이브리드 ISA** + 롤링 키 (분기·클로저·예외 처리 등)
- **프레임 공유 & 컴파일 타임 슬롯 퍼뮤테이션**:
  - 단일 호출 프레임 내 `slots[]` 배열을 노드 간 복사 없이 공유하되, 컴파일 타임에 **노드별 레지스터/슬롯 인덱스 매핑을 다르게 치환** (`VM-A`의 `R0`이 `VM-B`에서는 `R4`). *(재귀·병렬 호출의 독립 프레임 규약은 [RUNTIME_CONTRACT.md](./RUNTIME_CONTRACT.md) §2 참고)*
  - JS의 TCO 부재를 해결하기 위해 블록 간 전환은 경량 **트램펄린 루프**로 처리.
- **단일 훅 포인트(Choke Point) 방어**:
  - 다음 `(vmId, pc)` 전환 대상은 평문 정수가 아니라 이전 노드의 실행 상태에 결합된 **롤링 XOR/상태 토큰**으로 인코딩.

### 기둥 ②: 다형성 & 변형성 (Polymorphism & Metamorphism)
- **빌드 타임 다형성 (저비용)**:
  - 빌드 시드마다 opcode 번호, 피연산자 배치 순서, 레지스터 매핑, 상수 풀 인코딩, 바이트코드 롤링 키 랜덤화.
- **변형성 (구조 변이)**:
  - **슈퍼오퍼레이터(Superoperators)**: 자주 연속 실행되는 IR 패턴(예: `LOAD_CONST + ADD`, `GET_PROP + CALL`)을 빌드마다 동적으로 단일 복합 핸들러로 융합 → **디스패치 횟수 감소(속도 향상) + 핸들러 시그니처 파괴(보안 향상)의 Win-Win**.
  - **핸들러 변이**: MBA(Mixed Boolean-Arithmetic), 등가 연산 치환, 조건 반전, 소량의 Decoy 핸들러 주입.
  - **메타-변형성(Metamorphic Mesh)**: 빌드마다 메쉬 노드 개수, 아키텍처 조합, 전환 토폴로지 자체가 변형됨.
- **JIT 친화성 유지**:
  - 간접 함수 테이블 호출 남발 대신 V8이 최적화하기 좋은 **밀집된(dense) `switch` 루프**, 로컬 변수 캐싱, 최소한의 객체 할당 지향.

### 기둥 ③: 비동기성 & 파이버 인터리빙 (AI 분석 저항성)
AI 리버싱(정적 LLM 컨텍스트 추론 + 동적 에이전트 트레이스 요약)을 방해하기 위해 **동기/비동기 대상을 분리**하여 적용한다. (동기 함수에 `Promise`를 강제하는 **Async Color 문제** 방지)

- **Mode A — 동기 함수용: 협력적 파이버 메쉬 (Cooperative Fiber Interleaving)**
  - 실제 `Promise` 할당 없이, 동기 실행 내부를 **가상 파이버(Coroutine) 슬라이스**로 분할.
  - 진짜 연산 파이버 + 상태 키 갱신 파이버 + 소량의 Decoy 파이버를 이종 VM 노드들에 걸쳐 번갈아 스케줄링.
  - **효과**: 동기 함수 API 100% 보존, 제로 할당 고속 실행, 동적 트레이스에 진짜/가짜 연산이 비선형적으로 인터리빙되어 LLM의 로직 재구성 정확도 급감.
- **Mode B — `async` 함수 / 최상위 엔트리용: Coarse-Grained Async Mesh Hopping**
  - 핫 루프 내부는 동기 고속 유지.
  - **VM 노드 전환 경계(전체 실행 중 드문 체크포인트)**에서만 `queueMicrotask`, `Promise.resolve().then`, `MessageChannel`을 교차 사용해 다음 노드로 핸드오프.
  - **효과**: 성능 저하 극소화 + 동기 콜스택 단절 + 이벤트 루프 실행 순서(Microtask vs Macrotask) 의존성으로 정적 심볼릭 실행 무력화.
- **에이전트 후킹 방어 (보너스)**:
  - 초기 부트스트랩 시 네이티브 비동기 API 참조를 클로저로 캡처하고, 필요시 경량 변조 감지 적용.

### 기둥 ④: 동적 인스턴스화 (Dynamic Instantiation)
빌드 타임 다형성을 **런타임 다형성**으로 확장하되, 브라우저 CSP(`unsafe-eval` 제한)와 엔진 파싱 비용을 고려해 계층화한다.

- **기본 코어 (CSP 100% 안전 + 초고속): Lv.1 동적 팩토리 + Lv.3 체인형 지연 생성·폐기**
  - 정적 번들에는 VM 템플릿 팩토리만 포함 (`eval` / `new Function` 미사용).
  - 시작 시 `VM-0`만 생성되며, `VM-0`의 **정적 슬라이스 다이제스트**(실행 경로 비의존, [INV-C1](./RUNTIME_CONTRACT.md))를 시드로 삼아 **`VM-1` 인스턴스(동적 디코딩 테이블·슬롯 매핑)를 지연(Lazy) 생성**.
  - 제어권 이양 후 이전 노드 테이블은 덮어쓰기(Wipe)하거나 에폭 만료 처리.
  - **AI 에이전트 방어 효과**: 노드 아티팩트가 앞단 노드의 정적 다이제스트에 묶여 있어 단독 추출 시 KDF·팩토리 에뮬레이션이 필요하다. 즉 **단독 실행을 원천 차단하지는 않으며**, 에이전트의 재조립 비용을 높이는 계층으로 취급한다([THREAT_MODEL.md](./THREAT_MODEL.md), `N-2`).
- **고급 옵션 (`runtimeSynthesis: true`): Lv.2 런타임 코드 합성 (`new Function`)**
  - Node.js, Electron, 혹은 `unsafe-eval` 허용 환경용 Opt-in.
  - 실행 세션당 1회, 암호화된 레시피로부터 변형된 핸들러/디스패처 JS 코드를 즉석 조립해 인스턴스화 및 캐싱.
- **성능 절대 규칙**: 함수 호출이나 루프 반복마다 인스턴스화하지 않고, 반드시 **세션 / 에폭 / 최초 노드 진입 단위(Coarse-grained)**로만 생성.

---

## 5. 컴파일러 파이프라인 초안

```mermaid
flowchart TD
    A["JS Source"] --> B["Parser (AST)"]
    B --> C["Lowering & Normalization<br/>(Unified CFG / SSA IR)"]
    C --> D["Loop-Aware Mesh Partitioner<br/>(Hot Loop 응집 + 경계 분할 + 파이버 슬라이싱)"]
    D --> E1["Backend A<br/>(Register ISA + Superops)"]
    D --> E2["Backend B<br/>(Stack ISA + MBA Mutation)"]
    D --> E3["Backend C<br/>(Hybrid ISA + Rolling Key)"]
    E1 --> F["Per-Node Handler Tree-Shaking<br/>& Slot Permutation & Chained Keygen"]
    E2 --> F
    E3 --> F
    F --> G["Mesh Runtime Emitter<br/>(Dynamic Factories + Fiber/Async Trampoline + Encrypted Bytecode)"]
```

---

## 6. 미정 사항 & 다음 논의 주제 (Open Questions)

- [ ] **컴파일러 구현 언어**: TypeScript (Node.js/Bun — 빠른 프로토타이핑, JS 테스트 생태계) vs Rust (`oxc`/`swc` 기반 초고속 컴파일)
- [ ] **1차 MVP JS 문법 지원 범위**: ES6 핵심 서브셋(변수, 연산, 분기, 루프, 함수, 클로저, 객체/배열, 예외) 우선 구현 후 `async/await`·`class`·제너레이터 확장 여부
- [ ] **가상화 적용 단위**: 어노테이션/지정 함수 선택 가상화(Selective) vs 파일/번들 전체 변환
- [ ] **정량 목표치**: 런타임 최소 크기(KB), 네이티브 대비 목표 실행 속도 배수, 타겟 환경(브라우저 CSP / Node.js / 번들러 플러그인)
- [ ] **검증 및 벤치마크 전략**: 시맨틱 동등성 테스트 스위트(Test262 서브셋 등) + 속도/크기 벤치마크 + AI 분석 저항성 테스트 방법론
