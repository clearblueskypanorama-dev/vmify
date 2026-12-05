# `vmify` — 상세 설계 명세서 (Architecture & MVP Spec)

> 본 문서는 `vmify`의 **상위 설계 기준서(Canonical Spec)**이다.  
> 원시 아이디어([IDEA.md](./IDEA.md))와 설계 비판([CRITIQUE.md](./CRITIQUE.md))을 반영해 확정된 아키텍처, 문서 체계, 프리셋, 로드맵을 정의한다.

## 문서 지도 (Document Map)

| 문서 | 역할 |
| :--- | :--- |
| [IDEA.md](./IDEA.md) | 원시 컨셉 & 유사 시스템 조사 기록 (보관용, 본 문서가 상위 기준) |
| [CHAOS_CANOPY_IDEAS.md](./CHAOS_CANOPY_IDEAS.md) | 혼돈의 수풀(Chaos Canopy) 3축 아이디어 카탈로그 (초기 10선 트리아지 + 기괴한 계산 모델·JS 어두운 구석·LLM 인지 해킹 15선, 선별용) |
| [CRITIQUE.md](./CRITIQUE.md) | 설계 비판 및 이슈 레지스터 (`C-1~2`, `H-1~4`, `M-1~3`, `L`, `D-1~5`, 후속 `N-1~12`) |
| [RUNTIME_CONTRACT.md](./RUNTIME_CONTRACT.md) | **코드 착수 전 필수** — 1급 불변식(`INV-C1`, `INV-T1~T4`), 재진입 프레임 스택, 메타데이터·CSP·Wipe 계약 |
| [IR.md](./IR.md) | **코드 착수 전 필수** — `ModuleIR`/`FunctionIR`, opcode 의미표(`ADD_ANY`/`ADD_I32`), `for(let)`/TDZ, `VmBackend` 인터페이스 |
| [THREAT_MODEL.md](./THREAT_MODEL.md) | 공격자 계층·가정(Kerckhoffs)·예산·비목표, Decoy 한계, 탐지/대응 분리 |
| [BENCH_GATES.md](./BENCH_GATES.md) | `1.0×` 기준선, Phase 1 디스패처 스파이크 게이트(`G-1`), 동기 압축 및 함수당 팽창 예산(`G-2`), Phase별 게이트 |
| [PHASE0_SPIKE.md](./PHASE0_SPIKE.md) | Phase 0 `G-0` 스파이크 결과(`oxc-parser` 스코프/TDZ 미제공), 기준선 측정, V8 스택 깊이 |
| [PHASE1_SPIKE.md](./PHASE1_SPIKE.md) | Phase 1 `G-1` 디스패처 스파이크 실측(런타임 코어·인코딩 확정, `ns/op` 기준선 및 전체 파이프라인 재측정) |
| [VM_REFERENCE.md](./VM_REFERENCE.md) | 외부 VM 참조 노트 — 기능별 구현 결정 기록(INC/DEC, TDZ, 전역, 예외, async, 클래스, 이터레이터, 네이티브 콜백 등) |
| [vmify_v2_anti_ai_hardening_design_final.md](./vmify_v2_anti_ai_hardening_design_final.md) | **`V2-8` 정본** — 3대 진화 축·7대 방어 메커니즘, Wire v6, `V2-8a`~`f` 구현 상태, 게이트·한계 |
| `adr/` | 핵심 결정 기록: [ADR-0001](./adr/0001-node-cache-key-invariant.md) (`D-1`), [ADR-0002](./adr/0002-mvp-backend-topology.md) (`D-2`), [ADR-0003](./adr/0003-spike-gate-and-budgets.md) (`D-3/D-4/H-2`), [ADR-0004](./adr/0004-sync-fiber-default-preset.md) (`D-5`), [ADR-0005](./adr/0005-role-archetypes-and-chaos-canopy.md) (역할 아키타입·혼돈의 수풀·동적 풀·2단계 서버 합성), [ADR-0006](./adr/0006-stack-backend-and-mesh-plugin.md) (`G-2.5` StackBackend·스택 서브 ISA·이종 메쉬, Deferred), [ADR-0007](./adr/0007-phase3-polymorphic-mesh-and-chaos-v2.md) (`D24`~`D31`), [ADR-0008](./adr/0008-phase4-async-fiber-and-opt-in-hardening.md) (`D32`~`D38`), [ADR-0009](./adr/0009-v2-architecture-and-migration.md) (v2 아키텍처·마이그레이션, `D39`~`D44`) |
| `reviews/` | 라운드별 설계 검토 색인([README.md](./reviews/README.md)) 및 Round 3 검토([2026-12-02-phase2-design.md](./reviews/2026-12-02-phase2-design.md): `P2-1`~`P2-11` 및 마일스톤 재정렬) |

---

## 1. 확정된 핵심 의사결정 요약

| 영역 | 확정 결정 | 근거 / ADR |
| :--- | :--- | :--- |
| **1차 타겟 환경** | **브라우저 우선 JS** (추후 JS + Wasm 이종 노드 확장 고려) | CSP 안전성·번들 크기·초기 기동 속도 중시 |
| **컴파일 단위** | **하이브리드** — 선택적 가상화 기본(`"use vmify"` 디렉티브·함수 선택자) + 전체 파일 가상화 옵션 | DOM/UI는 네이티브 유지, 핵심 로직만 메쉬 진입 |
| **구현 기술 스택** | **TypeScript** (Node.js v26 + `pnpm` v11) + 고속 파서(`oxc-parser` 등) | npm·프론트엔드 번들러 직결, 추후 Wasm 직접 생성 가능 |
| **MVP JS 문법 범위** | **ES6 핵심 + `async/await`** (AST Desugaring 선행, `strict` 모드 명시) | [IR.md](./IR.md) (`class`/`generator`는 2차, 양방향 외부 클로저 캡처는 Phase 2) |
| **CSP & 동적 인스턴스화** | **CSP-Safe 기본**: Lv.1 동적 팩토리 + Lv.3 **불변 지문(`H`) DAG 체인** + `NodePool`(0→지연 스폰·`pins===0` LRU Wipe) + **2단계 서버 합성 API**(`prepareIR`/`synthesizeFromIR`) | [ADR-0001](./adr/0001-node-cache-key-invariant.md), [ADR-0005](./adr/0005-role-archetypes-and-chaos-canopy.md), `INV-C1` (클라이언트 Lv.2 `new Function` 및 `perCallDecode`는 Opt-in) |
| **메쉬 백엔드 & 혼돈 수풀** | **Phase 2: 프리셋 유도 엔진(`fast`: 단일 통합 레지스터 / `balanced`: `compute`·`data`·`control` / `hardened`: 4종, `async` 미사용 시 제거) × 가변 논리 노드 풀 + 혼돈의 수풀(Chaos Canopy)** → **Phase 2.5: `data`에 `StackBackend` 편입** | [ADR-0002](./adr/0002-mvp-backend-topology.md), [ADR-0005](./adr/0005-role-archetypes-and-chaos-canopy.md), [IR.md](./IR.md) §4.8·`VmBackend` 계약 |
| **동기 파이버 기본값** | `fast`/`balanced`는 **단일 트램펄린** 기본, 동기 파이버 인터리빙은 **`hardened`/Opt-in 격리** | [ADR-0004](./adr/0004-sync-fiber-default-preset.md), `INV-T1~T4` |
| **성능·크기 기준선** | **`1.0× = 비난독화 네이티브 JS`**, 현재 표는 **잠정 목표**이며 **Phase 1 스파이크(`G-1`) 실측 후 확정** | [ADR-0003](./adr/0003-spike-gate-and-budgets.md), [BENCH_GATES.md](./BENCH_GATES.md) |
| **자기방어(안티디버깅)** | **탐지/대응 분리** — 비침습 기본(`passive`), 공격적 트랩은 `hardened` + `aggressiveTrap: true` 전용 | [THREAT_MODEL.md](./THREAT_MODEL.md) |
| **패키징 & 검증 (DoD)** | **`pnpm` 모노레포** (`core` + `cli` + `bench`) + **3축 검증** (시맨틱·성능/크기·정적 지표) | 코어 안정화 직후 Vite/Rollup/esbuild 플러그인 추가 |

---

## 2. 모노레포 구조

```text
vmify/
├── package.json
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── docs/
│   ├── IDEA.md
│   ├── SPEC.md
│   ├── CRITIQUE.md
│   ├── RUNTIME_CONTRACT.md
│   ├── IR.md
│   ├── THREAT_MODEL.md
│   ├── BENCH_GATES.md
│   └── adr/
└── packages/
    ├── core/                   # 컴파일러 파이프라인 & 런타임 이미터 (@vmify/core)
    │   └── src/
    │       ├── frontend/       # 파싱, 선택적 타겟 추출, AST Desugaring
    │       ├── isa/            # 단일 ISA 스펙(spec.ts) & 바이트코드 구조 검증기(validate.ts)
    │       ├── ir/             # AST 유틸(ast.ts), 스코프 분석(scope.ts), CFG IR 타입, 모듈형 lower/
    │       ├── mesh/           # Loop-Aware 파티셔너, 슬롯 퍼뮤테이션, 파이버 슬라이서, 불변 지문 체인
    │       ├── mutation/       # 슈퍼오퍼레이터 탐색·융합, ADD_I32 한정 MBA/변이, ISA 랜덤화
    │       ├── backends/       # VmBackend 인터페이스, RegisterBackend, StackBackend(Phase 2.5)
    │       ├── runtime/        # 워드 인코더(encode.ts), 타입/값/강제변환/핸들러, 레지스터 VM(vm.ts) 및 이미터
    │       └── index.ts        # Public API: obfuscate(code, options)
    ├── cli/                    # CLI 도구 (@vmify/cli)
    └── bench/                  # 3축 검증 스위트 (시맨틱·계약 테스트, G-1 스파이크, 크기·정적 지표)
```

---

## 3. 컴파일러 파이프라인 개요

세부 시맨틱과 불변식은 [IR.md](./IR.md) 및 [RUNTIME_CONTRACT.md](./RUNTIME_CONTRACT.md)를 따른다.

```mermaid
flowchart TD
    In["JS Source"] --> P["1. Frontend<br/>oxc-parser + Target Selector ('use vmify' / full)<br/>+ AST Desugaring (for-let, destructuring, ?., ...)"]
    P --> IR["2. IR Lowering<br/>Normalized CFG IR (strict flag, ADD_ANY/ADD_I32)<br/>+ Scope/TDZ/Closure Cells + Exception Ranges + Await"]
    IR --> Part["3. Mesh Planner (Stage 2: synthesizeFromIR)<br/>Edge-Closed Region + Preset-Derived Archetypes + Adaptive Logical Nodes (K)<br/>+ Per-Node Slot Permutation (π_k) + Chaos Canopy Sidecars + INV-C1 DAG Chain"]
    Part --> Mut["4. Polymorphic & Metamorphic Passes<br/>Per-Pass Sub-Seed PRNG + Superoperator Mining/Fusion + Anti-AI Operand/Key Blinding<br/>+ Per-Node ISA Shuffling + Guarded MBA"]
    Mut --> B1["5a. Specialized Archetype Engines<br/>(compute: Switch / data: Key-Blinded + Ph2.5 Stack / control: Handler Composer / async)"]
    Mut --> B2["5b. Chaos Canopy Micro-Engines (M2.3 설계)<br/>(Stateless BraidQuandle-VM / MapQueue-VM / GenPingPong-VM / Ph3 OISC — π_A→π_B & Route Calc)"]
    B1 --> Emit["6. Mesh Runtime Emitter<br/>NodePool (0->Lazy Spawn, pins===0 LRU Wipe) + Sync/Async Trampoline (INV-T1~T3)<br/>+ Varint/[LZSS]/XOR/Base64 Packer + Live Getter/Setter Native Glue"]
    B2 --> Emit
```

### 3.1 핵심 구조 원칙 (용어 정리 포함)
1. **프레임 배열 공유(Frame Sharing), 슬롯 퍼뮤테이션(Slot Permutation) 및 혼돈 브릿지**:
   - **프레임 배열 공유**: 단일 `CallFrame` 내 `slots[]` 배열을 메쉬 노드 간 공유한다. (재귀·병렬 호출 시에는 호출마다 독립된 `CallFrame`을 할당한다 — [RUNTIME_CONTRACT.md](./RUNTIME_CONTRACT.md) §2.)
   - **컴파일 타임 슬롯 퍼뮤테이션**: `fast`는 함수별 단일 물리 슬롯 배치 $\pi_{fn}(r)$로 `MESH_JUMP` 복사 비용 `0`을 유지하고, `balanced`/`hardened`는 노드별 독립 슬롯 배치 $\pi_k(r)$를 부여해 경계의 **혼돈 VM(Chaos Canopy)**이 $\pi_A \to \pi_B$ 재배치와 다음 목적지 산출을 수행한다([ADR-0005](./adr/0005-role-archetypes-and-chaos-canopy.md)).
2. **역할 특화 파티셔닝(Edge-Closed Region + Superset) & 혼돈의 수풀(Chaos Canopy)**:
   - 파티셔닝 단위는 **edge-closed region**([IR.md](./IR.md) §4.7)이며, `fast`는 단일 통합 레지스터 엔진(사용 opcode 트리셰이킹)을 쓰고, `balanced`(`compute`·`data`·`control`, `isAsync` 시 최소 브릿지)·`hardened`(4종, `async` 기본 포함·`isAsync` 부재 시 제거)는 [IR.md](./IR.md) §4.8 완전 분할표를 기본 배정 힌트로 사용한다. 핫 루프(`loopDepth >= 1`) 및 region 응집을 위해 `(아키타입, 실제 사용 opcode)` 쌍 단위로 필요한 핸들러를 추가 포함(superset)해 루프 내부 `MESH_JUMP` 및 혼돈 VM 진입을 금지한다.
   - (`M2.3` 구현 완료) 전문화 VM들은 혼돈 VM의 존재를 전혀 모른 채 불투명 `CHAOS_JUMP(edgeId, salt16)`만 라우터에 전달하며, 라우터가 경계에서 **교차 1회용 무상태**·비예외 순수 연산 기반의 기괴 ISA(`BraidQuandle-VM`, `MapQueue-VM`, `hardened` `GenPingPong-VM`, Phase 3 `OISC`) 혼돈 VM을 투명하게 삽입한다. 혼돈 활성 시 평문 `π_k` 제거를 위해 비진입 노드(`k ≥ 1`)의 `y`(`permutation[]`) 테이블을 번들에서 생략한다([IR.md](./IR.md) §4.12).
3. **물리 템플릿(소수) × 동적 논리 노드 풀(`NodePool`, 다수·가변) & `INV-C1` 체인**:
   - 물리 엔진 코드는 소수 아키타입 + 초소형 혼돈 마이크로 엔진으로 억제하고, **동일 아키타입 내 노드 간 차이는 데이터(`π_k`, opcode LUT, 암호화 슬라이스)로 한정**한다. 논리 노드 수 `K`는 프리셋별 범위(`fast` 1~2, `balanced` 4~16, `hardened` 8~32+)에서 `nodeCount` 상한 옵션을 먼저 노출하고 자동 결정식은 M2 실측 후 확정한다.
   - (`M2.4` 구현 완료 2026-12-03, [IR.md §4.13](./IR.md)) 기동 시 활성 노드는 `0`개이며, `INV-C1` 선행 다이제스트 체인 키로 수요 기반 지연 스폰(`code-only` 비파괴 1회 복호화)하고 **노드 단위 `pins === 0`인 유휴 노드만 `fill(0)` Wipe 후 LRU 퇴거**한다(`balanced`/`hardened` 기본 `maxResidentNodes = 4`, 자기 점프 `acquire`/`release` 생략, 비동기 폐기 `releaseExecution` 일괄 회수, [RUNTIME_CONTRACT.md](./RUNTIME_CONTRACT.md) §2.4).
   - `prepareIR(code, opts)`(빌드 타임 1회, `schemaVersion: 1` JSON 직렬화)와 `synthesizeFromIR(prepared, { seed })`(패스별 독립 서브시드, 시드당 ~1~3ms) 2단계 API를 분리해 정적 번들과 **2단계 서버/엣지 합성**을 동일 코어로 지원한다.
4. **동기 안전 바이트코드 패키징 (`H-2`, `INV-T1` 준수)**:
   - `varint 직렬화 → [rawBytecode > 1KB ? 초소형 동기 LZSS(~300~500B) : 무압축] → Rolling XOR → Base64/Base85`.
   - 비동기 전용 브라우저 `DecompressionStream`은 사용하지 않는다.
5. **타입 안전 MBA 변이 (`H-4`)**:
   - 일반 `+`(`ADD_ANY`)는 호스트 JS `+`에 위임해 `ToPrimitive`/`BigInt`/`-0`/`NaN`을 100% 보존하고, MBA 변이는 32비트 정수로 확인된 `ADD_I32` 및 정수 비트 연산에만 허용한다.

---

## 4. 3단계 프리셋 매트릭스 (성능 축 / 보안·호환성 축 분리)

> **기준선 상태**: Phase 1 `G-1` 실측([PHASE1_SPIKE.md](./PHASE1_SPIKE.md), [BENCH_GATES.md](./BENCH_GATES.md) §2.3)으로 **단일 인터프리터 속도 기준선(`ns/op` 주 지표 + 네이티브 `1.0×` 보조 배수)을 확정**했다. 크기·팽창 배수 및 다중 노드 프리셋 수치는 **Phase 2 (`G-2`) 이미터·패커 구현 후 실측 확정**한다.

### 4.1 성능·크기 축 (Performance & Size Axis)

| 항목 | `fast` | `balanced` (기본값) | `hardened` |
| :--- | :--- | :--- | :--- |
| **물리 아키타입 / 논리 노드 수 (`K`)** | 단일 통합 레지스터 엔진 (사용 opcode 트리셰이킹) / **1~2 논리 노드** (`nodeCount` 상한 옵션) | `compute`·`data`·`control`(트리셰이킹, `isAsync` 시 최소 브릿지) / **4~16 논리 노드** (`NodePool` LRU) | 4종(`async` 기본 포함, `isAsync` 부재 시 제거) + 혼돈 / **8~32+ 논리 노드** (`NodePool` LRU+에폭) |
| **슈퍼오퍼레이터** | 활성 (성능 최적화 중심) | 활성 (성능+난독화 균형) | 적극 활성 |
| **동기 압축 (LZSS > 1KB)** | 비활성 (literal) | 활성 (packed) | 활성 (packed) |
| **고정 런타임 크기 (min+gzip, 잠정)** | **≤ 5 KB** | **5 ~ 10 KB** | 10 ~ 20 KB |
| **함수 1개당 팽창 배수 (min+gzip, 잠정)** | **≤ 2.0×** | **≤ 3.0×** | ≤ 5.0× |
| **단일 VM 명령 비용 (`G-1` 확정 주 지표)** | **≤ 14~15 ns/op** (트리셰이킹 시 ≤ 11 ns/op 지향) | **≤ 15~20 ns/op** | ≤ 30+ ns/op |
| **핫 루프 속도 (네이티브 `1.0×` 대비, 워크로드별)** | 배열 스캔 **≤ 15×** / 정수 해시 **≤ 40×** (`G-1` 확정) | 배열 스캔 **15 ~ 25×** / 정수 해시 **35 ~ 50×** (잠정) | **30 ~ 80×+** (잠정) |

> **`M2.1` 패키징 정책 (2026-12-03)**: `ObfuscateOptions.packaging?: 'literal' | 'packed'`가 프리셋 기본값을 덮어쓴다. 기본은 `fast` literal / `balanced`·`hardened` packed이다. 프리셋별 실측 기준선은 [BENCH_GATES.md](./BENCH_GATES.md) §3.2.
>
> **`M2.2` `K` 기본값 (2026-12-03, D2)**: `balanced`/`hardened`의 기본 논리 노드 수는 **존재하는 아키타입 수(3~4)**다. `nodeCount`는 상한만 노출하며(`balanced` 16, `hardened` 32), 같은 아키타입 노드 확대는 혼돈 수풀(`M2.3`)·`NodePool`(`M2.4`) 이후로 미룬다. 표의 `4~16`/`8~32+`는 상한 범위다.

### 4.2 보안·시맨틱·도구 호환성 축 (Security & Compatibility Axis)

| 항목 | `fast` | `balanced` (기본값) | `hardened` |
| :--- | :--- | :--- | :--- |
| **ISA 랜덤화·슬롯 퍼뮤테이션·롤링 키** | 활성 | 활성 | 활성 + 에폭 키 회전 |
| **MBA 변이 (`ADD_I32`/정수 비트 한정)** | 비활성 (등가 치환만) | 경량 (비-핫루프) | 광범위 |
| **Decoy 핸들러 / Decoy 파이버 상한** | 0% / 0% | ≤ 5% / **0%** (옵트인 시 ≤ 15%) | ≤ 15% / **≤ 35%** |
| **동기 파이버 인터리빙 (`INV-T1/T2`)** | 비활성 | **비활성 (단일 트램펄린)** | 활성 (옵트인으로 `balanced` 허용) |
| **비동기 메쉬 호핑 (`INV-T3`, `async` 전용)** | `await` 지점만 | 첫 `await` 이후 제한적 (opt-in, 1~8회) | 첫 `await` 이후 마이크로태스크 교차 (최대 8회) |
| **혼돈의 수풀 (Chaos Canopy, [ADR-0005](./adr/0005-role-archetypes-and-chaos-canopy.md))** | 비활성 (단일 `π_fn` 공유) | 활성 (경계 1-hop: `π_A→π_B` + 라우트 산출) | 적극 활성 (1~3-hop 체인 + Ph3 경계 연산 납치) |
| **동적 인스턴스화 (`INV-C1`)** | Lv.1 Lazy Factory (`NodePool`) | Lv.1 + Lv.3 DAG 체인 + `NodePool` (`pins===0` LRU Wipe) | Lv.1 + Lv.3 + 에폭 회전 Wipe (+ Opt-in `perCallDecode` / 클라 Lv.2 / 2단계 서버 합성) |
| **안티디버깅·안티후킹 대응** | 없음 | 비침습 (네이티브 API 캡처·지문 검증) | `passive` 기본 (`aggressiveTrap`·`degradeOnTamper`는 명시적 Opt-in) |
| **함수 메타 (`.name`/`.length`) 보존** | 보존 | 보존 | 기본 비보존 (`preserveMetadata` 옵션) |
| **정상 도구 호환 (Sentry / DevTools / CSP)** | ✅ 완전 호환 | ✅ 완전 호환 | ✅ 호환 (`aggressiveTrap`·`degradeOnTamper`·Lv.2 제외 시) |

---

## 5. 단계별 구현 로드맵 및 통과 게이트

각 Phase의 상세 통과 기준은 [BENCH_GATES.md](./BENCH_GATES.md)를 따른다.

- **Phase 0 (`G-0`) — 모노레포 부트스트랩**
  - `pnpm` 워크스페이스(`core`, `cli`, `bench`), TypeScript, `vitest`, `oxc-parser`, 벤치마크/gzip 측정 하네스 구축.
  - **`G-0` 통과(2026-12-01)**: `vitest`·벤치/gzip 하네스·`oxc-parser` 스코프 스파이크 완료. `oxc-parser@0.72.3`은 스코프/심볼 메타데이터를 노출하지 않아 **`CUSTOM_SCOPE_PASS_REQUIRED`**로 판정했다([PHASE0_SPIKE.md](./PHASE0_SPIKE.md), `N-12`).
- **Phase 1 (`G-1` 공식 게이트) — 단일 고속 Register VM + 디스패처 스파이크 벤치**
  - **선행 스파이크 완료(2026-12-02):** `packages/core/src/runtime/`의 ISA·인코더·가상 호출 스택을 먼저 확정하고, 수기 조립한 커널 3종으로 비용을 측정했다. 체크섬은 모두 일치했고, `slots: unknown[]` 기준 `k-int-hash` 10.51 ns/op·`k-array-scan` 12.00 ns/op(네이티브 대비 32.5×·11.6×)다. `G-1` 기준선은 [BENCH_GATES.md](./BENCH_GATES.md) §2.3에 확정됐다([PHASE1_SPIKE.md](./PHASE1_SPIKE.md)).
  - **슈퍼오퍼 융합은 Phase 1 범위다:** `mineSuperoperators`의 최소 버전을 Phase 1에 두고, 비교+분기, 비트 테스트+분기, xorshift, rotate, 증가+백엣지 idiom을 융합한다.
  - **ISA 단일 선언·검증 완료(2026-12-01):** `packages/core/src/isa/`에 opcode 표(operand kind 포함)와 구조 검증기를 두어, opcode 추가 시 핸들러 누락이 빌드 실패가 된다. 상세는 [IR.md](./IR.md) §5.1.
  - **백엔드 v0 완료(2026-12-02):** `packages/core/src/backends/register.ts`가 `FunctionIR`을 워드 인코딩 ISA로 내린다. v0는 가상 레지스터↔물리 슬롯 항등 매핑, 함수별 상수 풀, 블록 라벨 분기이며, 표현할 수 없는 IR 노드는 `UnsupportedIrError`로 거부한다. 생성물은 매번 `validateProgram`을 통과해야 한다.
  - **lowering v0 완료(2026-12-02):** `packages/core/src/ir/lower.ts`가 식·변수·`return`·블록·단락 연산·`if`/`while`/`do-while`/`for`·`break`/`continue`·정적 직접 호출을 `FunctionIR`로 내린다. 모듈 소스 전용이며, TDZ는 스코프 진입의 `LOAD_UNINIT`과 모든 읽기 앞 `CHECK_TDZ`로 처리한다. 객체·클로저·`try`·동적 호출은 다음 조각에서 다룬다.
  - **차등 오라클 완료(2026-12-02):** `packages/core/test/differential.test.ts`가 같은 스니펫을 네이티브와 VM에서 실행해 `{ 값, 던진 에러 생성자 }`를 비교한다. 같은 realm `with` 샌드박스로 격리하고, 컴파일 결정성(2회 동일 바이트코드)도 함께 검사한다. 코퍼스 84건.
  - **객체·프로퍼티 완료(2026-12-02):** 객체/배열 리터럴과 멤버 읽기·쓰기·복합할당·증감, `in`, `delete`, 문자열 프로퍼티를 지원한다. ISA에 `OBJ_NEW`/`ARR_NEW`/`GET_PROP`/`SET_PROP`/`DEL_PROP`/`IN`을 추가했고, `null`/`undefined` 프로퍼티 접근은 `TypeError`로 네이티브와 일치한다.
  - **동적 호출 완료(2026-12-02):** `CALL`(callee 슬롯)·`CALL_METHOD`(수신자 바인딩)·`GET_THIS`·`MAKE_FUNCTION`을 추가했다. 함수 선언은 스코프 진입에서 함수 값으로 초기화되어 호이스팅되고, 정적으로 증명된 호출은 `CALL_DIRECT`로 내린다. `Math.floor`, 배열/문자열 메서드, `this` 사용 메서드가 동작한다.
  - **`new` 완료(2026-12-02):** 네이티브 생성자는 Reflect.construct로 처리한다. VM 함수 생성은 아직 거부한다.
  - **예외(try/catch) 완료(2026-12-02):** 블록→핸들러 표를 백엔드가 생성하고, 인터프리터가 예외를 받아 가장 안쪽 핸들러로 점프한다. 핸들러가 없으면 프레임을 pop하며 호출자로 전파한다.
  - **`finally` 완료(2026-12-02):** lowering 시점 복제로 구현했다. 정상 완료·`return`·`break`·`continue`·예외 각 경로에 finalizer를 복제하고, 예외 경로는 finally 후 재던지기 블록을 쓴다. `await`가 들어와도 사본마다 독립적인 재개 지점을 가지므로 그대로 동작한다.
  - **async/await 완료(2026-12-02):** `async function` 선언과 `await` 식을 지원한다. `AWAIT`는 프레임을 정지시키고 `Promise.resolve(v).then(...)`이 재개하며, async 호출은 동기 접두부를 그대로 실행한 뒤 Promise를 반환한다. 미처리 throw는 반환된 Promise를 거부한다. async 화살표·함수 표현식은 함수 표현식 lowering과 함께 후속 조각으로 남긴다.
  - **함수 표현식·화살표 완료(2026-12-02):** 익명 함수 표현식과 화살표를 지원한다. 화살표는 생성 시점 `this`를 클로저에 보관해 호출 시 사용하며, async 화살표도 동작한다.
  - **구조분해 완료(2026-12-02):** 변수 선언·함수 매개변수·`catch` 매개변수의 객체/배열 패턴과 기본값을 지원한다. 매개변수는 단순 식별자면 기존 슬롯 레이아웃을 유지하고, 패턴/기본값이 있으면 인자 슬롯을 staging으로 써서 프롤로그에서 순서대로 구조분해한다(늦은 매개변수는 TDZ). 배열 패턴은 이터레이터가 아니라 인덱스 접근이다. rest와 대입 구조분해는 후속 조각에서 다룬다.
  - **`for-of` 완료(2026-12-02):** `iterable[Symbol.iterator]()`를 얻어 `next()` 루프를 IR 블록으로 내린다. 요소는 기존 패턴 lowering으로 바인딩하고, 캡처되는 반복 바인딩은 반복마다 새 셀을 만든다.
  - **템플릿 리터럴 완료(2026-12-02):** cooked quasi 상수와 보간 식을 `ADD_ANY`로 왼쪽부터 연결한다. 빈 quasi도 생략하지 않아 마지막 식이 항상 문자열로 강제된다. 태그드 템플릿은 문자열 배열·raw를 만들어야 해서 거부한다.
  - **대입 구조분해 완료(2026-12-02):** `[a, b] = x`, `({ a } = o)`, 중첩·기본값·멤버 대상을 지원한다. RHS를 먼저 평가하고 대상 참조를 왼쪽부터 기록하며, 패턴 순회는 선언·매개변수와 공유한다. `for-of` 헤드의 멤버·패턴 대입 대상도 열렸다.
  - **클래스 완료(2026-12-02):** 기본 `class` 선언·표현식, 생성자, 프로토타입·정적 메서드, 계산된 키, 내부 이름 바인딩을 지원한다. 전용 `VmClass` 값과 `MAKE_CLASS` opcode를 추가했고, `new`가 인스턴스를 만들어 VM 생성자를 실행한다. `typeof`는 `VmClass`/`VmClosure`를 `"function"`으로 본다.
  - **상속·`super` 완료(2026-12-02):** VM 클래스끼리의 `extends`, `super(...)`, `super.m(...)`, `super.prop` 읽기, 정적 `super`, 오버라이드, 기본 파생 생성자를 지원한다. `GET_SUPER`/`CALL_SUPER`/`SUPER_CALL`/`SET_THIS`/`SET_HOME`을 추가했고, 메서드 클로저의 `home`으로 `super` 기준을 잡는다. 네이티브 슈퍼클래스는 런타임 `TypeError`, `extends null`·`super` 대입은 lowering에서 거부한다. 필드, `#private`, getter/setter, static 블록은 앞선 클래스 조각에서 정리한 대로 거부한다.
  - **named function expression 완료(2026-12-02):** 함수 식을 평가할 때마다 이름 셀을 만들어 클로저 자신을 담는다. 이름은 본문·기본값에서만 보이고 바깥 바인딩을 가리며, `let`/`var`/매개변수가 이름을 가릴 수 있다. 이름 재할당은 `const`처럼 lowering에서 거부한다.
  - **`switch`·레이블 완료(2026-12-02):** `switch`는 discriminant를 한 번 평가하고 케이스 테스트를 소스 순서대로 엄격 동등 비교해 본문으로 분기한다. `default` 위치와 무관하게 테스트를 모두 평가하고 본문은 fallthrough한다. 레이블은 반복문·`switch` 타깃에 붙고, 그 외 문장은 exit 블록으로 감싼다. `break`/`continue`가 실행할 `finally`를 타깃 진입 시점 깊이로 제한해 루프 밖 finalizer의 조기 실행도 함께 고쳤다.
  - **클로저 완료(2026-12-02):** 캡처된 바인딩은 1-슬롯 셀로 승격한다. `CELL_NEW`/`CELL_GET`/`CELL_SET`/`MAKE_CLOSURE`로 캡처 체인을 전달하고, 중간 함수도 셀을 나른다. `for (let)`의 반복 바인딩은 update 직전에 새 셀을 만들어 클로저가 본 값을 보존하며, `continue`가 그 지점으로 간다.
  - **rest 완료(2026-12-02):** rest 매개변수와 배열·객체 패턴의 rest 요소를 지원한다. `REST_ARGS`가 실제 인자 배열을 잘라 매개변수에 바인딩하고, `ARRAY_REST`는 기존 배열 패턴처럼 숫자 인덱스로, `OBJECT_REST`는 own enumerable 문자열·심볼 키를 제외 키만 빼고 복사한다. 선언·매개변수·`catch`·대입·`for-of` 헤드에 적용된다.
  - **spread 완료(2026-12-02):** 호출·`new`·`super()`·배열 리터럴·객체 리터럴의 spread를 지원한다. 인자를 런타임 배열로 조립해 `CALL_ARGS`/`NEW_ARGS`/`SUPER_CALL_ARGS`로 넘기고, 배열 spread는 `for-of`와 같은 이터레이터 루프를 lowering에서 펼치며, 객체 spread는 own enumerable 문자열·심볼 키를 `CreateDataProperty`로 복사한다. spread가 없는 경로의 바이트코드는 바뀌지 않는다. 상세는 [VM_REFERENCE.md](./VM_REFERENCE.md) §14.
  - **`arguments` 완료(2026-12-02):** `GET_ARGS`가 프레임당 하나의 strict `arguments` 객체를 만들어 `arguments` 바인딩에 쓴다. 모듈 lowering은 항상 strict라 unmapped이며, 화살표는 기존 클로저 셀로 바깥 함수의 객체를 본다. 기본값 매개변수가 `arguments`를 읽을 수 있고, `length`·인덱스·`Symbol.iterator`·`callee` `TypeError`를 native와 맞춘다. 상세는 [VM_REFERENCE.md](./VM_REFERENCE.md) §15.
  - **`for await`·최상위 `await` 완료(2026-12-02):** `for await`는 `Symbol.asyncIterator`를 우선 쓰고 없으면 `Symbol.iterator`로 폴백하며, 각 step을 `AWAIT`로 기다린다. sync 폴백의 값은 한 번 더 await해 `AsyncFromSyncIterator`와 맞춘다. 모듈에 함수 밖 `await`/`for await`가 있으면 엔트리를 async로 빌드해 `runVm`이 Promise를 반환한다. 새 opcode 없이 기존 `AWAIT`·`CALL_ARGS`로 조립한다. 상세는 [VM_REFERENCE.md](./VM_REFERENCE.md) §16.
  - **`iterator.return()` 완료(2026-12-02):** `finally`와 iterator close를 하나의 abrupt-action 스택으로 합쳐 `break`/`continue`/`return`이 안쪽부터 실행한다. 본문·head 예외는 합성 예외 엔트리로 close 후 rethrow하고, close 오류는 삼킨다. 정상 종료 결과는 `REQUIRE_OBJECT`로 객체 여부를 검사한다. `next()` 자체의 예외는 close하지 않는다(native와 같음). 구현 중 `functionValue`의 캡처 셀 창 예약 누락과 중첩 finally `return`의 바깥 finally 누락도 함께 고쳤다. 상세는 [VM_REFERENCE.md](./VM_REFERENCE.md) §17.
  - **네이티브 콜백 완료(2026-12-02):** VM 함수 값을 실제 JS 함수로 바꾸고 메타데이터는 `WeakMap`에 둔다. 호스트 콜백(`Array.prototype.map`·`filter`·`reduce`·`sort`, `Promise.then/catch`, `setTimeout`, `bind`/`call`/`apply`)이 VM 함수를 직접 호출하면 독립 실행 스택으로 실행되고, async면 Promise를 반환한다. VM 내부 호출은 메타를 직접 써서 래퍼 홉이 없다. 상세는 [VM_REFERENCE.md](./VM_REFERENCE.md) §18.
  - **Phase 1 감사 버그 수정 & 모듈 분할 완료(2026-12-02):** 중복 데드 `Op.MAKE_CLASS` arm 제거, `RegExp` 리터럴 lowering + `NEW_REGEXP`(id 86, 매 평가 신규 인스턴스), `DEL_PROP` 원시값 박싱, `handlerAt` 중첩 구간 폭 기반 선택 수정(615/615 테스트 통과). 이어서 `ir/lower.ts`(2,901 LOC)를 비순환 `ir/lower/` 8개 모듈 + 공용 `ir/ast.ts`로, `runtime/vm.ts`(1,586 LOC)를 `runtime/{types,values,coerce,handlers,vm}.ts` 5개 모듈로 분할(핫 `switch` 인라인 유지, `spike:dispatcher` 무회귀).
  - **Phase 1 마무리 완료(2026-12-02 — `G-1` 종료):**
    - `ir/lower/expressions.ts`에 `(a + b) | 0`·`(a - b) | 0`·`(a * b) | 0` → `ADD_I32`/`SUB_I32`/`MUL_I32` 정수 하강 추가.
    - `backends/register.ts`·`backends/superops.ts`에 `RegisterBackend implements VmBackend`(`mineSuperoperators`·`compileNode`, `JLT`/`JGT`/`JSEQ`/`JBITNZ`/`ADD_JMP`/`XOR_USHR`/`ROTL` 피프홀 융합 및 fallthrough 생략)와 `mutation/prng.ts` 연결.
    - `frontend/selector.ts` (`"use vmify"` 선택적 추출, Phase 1 읽기 전용 외부 네이티브 캡처 검증, 쓰기 거부) + `runtime/emit.ts` (CSP-Safe, `eval`/`new Function` 0건, 핸들러·헬퍼 트리셰이킹 독립 JS 이미터) + `obfuscate()` Public API & `@vmify/cli`(`--mode`, `--preset`, `--seed`) 종단간 배선 완료.
    - 실측: 공식 커널 3종(`k-int-hash`, `k-array-scan`, `k-branch-fsm`) `obfuscate()` 출력에서 네이티브 체크섬 100% 일치, 최소 트리셰이킹 런타임 `648 B`(min+gzip), `kernelArrayScan` 팽창 배수 `2.85×`(min+gzip), **14개 스위트 / 624개 테스트 전체 통과**.
  - **선행 작업:** `packages/core/src/ir/scope.ts`에 경량 스코프/바인딩 패스를 구현한다. `var`/`let`/`const` 스코프, TDZ, `strict` 상속, `this`/`arguments`/`new.target` 판별, 클로저 캡처, `for (let)` 반복 바인딩을 다룬다. `for (let)` 캡처 회귀 검증은 `G-2`에 둔다.
  - **스코프 패스 완료(2026-12-02):** `analyzeScopes()`가 `ScopeGraph`(스코프·바인딩·참조·함수 컨텍스트)를 산출한다. `strict` 상속, `this`/`arguments`/`new.target` 귀속, mapped arguments 판정, `for (let)` 반복 바인딩 플래그를 포함한다. TDZ 삽입 위치는 lowering으로 미뤘다([IR.md](./IR.md) §4.5).
  - **스코프 오라클(2026-12-02):** `eslint-scope` 차등 비교 + 네이티브 `Function.length` + 동작 관찰로 검증한다. 이 오라클이 `switch` 스코프, 명명 함수 표현식, 구조분해 `paramCount`, 클래스 내부 이름 바인딩 누락을 실제로 잡았다.
  - Frontend(`"use vmify"` + Desugaring + `strict` 플래그) → CFG IR → `RegisterBackend` → 밀집 `switch` 런타임.
  - 내부 클로저 + 읽기 전용 외부 캡처(또는 `mode: 'full'`), 기본 `try/catch/finally` 통과.
  - **공식 게이트 `G-1`**: 디스패처 스파이크 벤치 및 `decode/dispatch/slot/key` 비용 분해표 산출 → [BENCH_GATES.md](./BENCH_GATES.md) §2.3 상한 통과, 프리셋 목표치 확정.
- **Phase 2 (`G-2`) — 역할 특화 아키타입 메쉬 + 혼돈의 수풀 + 동적 `NodePool` + 양방향 클로저 ([ADR-0005](./adr/0005-role-archetypes-and-chaos-canopy.md), [Round 3 검토](./reviews/2026-12-02-phase2-design.md))**
  - **M2.0 (메쉬 배선 격리 — `P2-1`)**: 2노드 메쉬, 단일 `π`, edge-closed region 분할 + 블록 참조 5종 재작성(`JMP`/`JMP_IF_FALSE`→`MESH_JUMP(nodeId, pc)`, `ExceptionEntry`, `finally`, `AWAIT`, `CALL` 반환 `(nodeId, pc)` 복원), 교차 JMP·예외·`finally`·`await` 차등 코퍼스 통과.
    - **구현(2026-12-02)**: `mesh/partition`·`rewrite` + `compileMeshModule`, `VmFunction.nodes[]`/`Frame.nodeIndex`, `MESH_JUMP` opcode(`id 87`). 진입 블록 노드는 항상 0, 교차 조건·`AWAIT`는 브릿지 블록, 교차 `catch`는 `catchNodeId`로 기록. M2.0 시점의 `compileModule`/`obfuscate()` 기본 경로는 단일 노드였다(M2.2에서 `balanced`/`hardened`가 메쉬로 전환).
  - **M2.1 (패커·크기 게이트·직렬화 — `P2-5`/`P2-6`/`P2-7`)**: 동기 바이트코드 패커(`Varint → [>1KB LZSS] → Rolling XOR(H) → Base64`) 라운드트립/퍼즈, `obfuscate()` 고정 픽스처 3종 크기 게이트 및 프리셋별 상한 단정문 연결, 패스별 독립 서브시드(`deriveSubSeed`) 및 `PreparedModule`(`schemaVersion: 1`) JSON 왕복 바이트 동일성 검증.
    - **구현(2026-12-03)**: 패커·`deriveSubSeed`·`packaging` 정책(`fast` literal / `balanced`·`hardened` packed)과 `packages/bench/test/size-gate.test.ts` 게이트를 연결했다. `prepareIR`/`synthesizeFromIR`와 `PreparedModule`(`schemaVersion: 1`, JSON-safe 상수)을 분리했고, JSON 왕복 후 `synthesizeFromIR` 출력의 바이트 동일성을 테스트로 고정했다.
  - **M2.2 (아키타입 분할·`π_k`·경계 브릿지·opcode 완전 분할 — `P2-4`/`P2-8`/`P2-10`/`P2-11`)**: **`M2.2` 착수 조건으로 `OPS` 전 키 + `IrTerminator` 7종 1:1 아키타입 커버리지 테스트와, 노드 엔진이 배정 블록의 사용 opcode 핸들러를 모두 포함하는지(superset 의무) 검사 추가**, 프리셋 유도 엔진(`fast` 단일 통합 레지스터 / `balanced` `compute`·`data`·`control` / `hardened` 4종) + `(아키타입, 실제 사용 opcode)` superset 트리셰이킹, 데이터 한정 논리 노드(`K` 실측 확정, `nodeCount` 상한), 노드별 슬롯 퍼뮤테이션(`π_k`) & ISA/피연산자 셔플, `INV-C1` DAG 정적 다이제스트 체인.
    - **구현(2026-12-03)**: `mesh/archetypes.ts`(93개 서로소 분할), `mesh/regions.ts`(SCC·`try/finally`·`AWAIT` 원자 region), `mesh/partition.ts`(region 아키타입 배정), `mesh/permute.ts`(`π_k`·연속 슬롯 윈도 identity), `runtime/integrity.ts`(`INV-C1` 1회 검증)를 추가했다. `VmNodeCode.engine`/`permutation`/`digest`와 `VmFunction.engine`을 직렬화·패커(version 2)에 반영했고, 런타임은 엔진별 중첩 `switch` + 경계 `π_A→π_B` 리맵을 쓴다. **결정 D2**: M2.2 기본 `K`는 존재하는 아키타입 수(3~4)이며 `nodeCount` 명시 상한(`balanced` 16, `hardened` 32)만 노출한다. `fast`는 바이트·속도 기준선을 그대로 유지한다.
  - **M2.3 (Chaos Canopy v1 — `P2-3`, Round 4 `P2-12`~`P2-27`/`D6`~`D11` 확정, 구현 완료 2026-12-03, [IR.md §4.12](./IR.md))**: 프리셋 유도 내부 플래그(`D6`), `runtime/chaos/` 단일 TS 소스 + emitter 고정 벡터 패리티(`D7`), 교차 1회용 무상태 혼돈 VM 3종(`BraidQuandle-VM` 전단사 증명 `N ≤ 128` `D8` + `MapQueue-VM` 내장 캡처·비순환 역산·`N ≤ 361` + `hardened` 2~3-hop `GenPingPong-VM` `N ≤ 256` + 단방향 비순환 fallback 체인), `Op.CHAOS_JUMP(edgeId, salt16)`(id 88, `salt16 >>> 0` forward 입력·범위 마스킹 `D9`), 함수 단위 혼돈 바이트 예산·`pc` guard·결정적 축소(`D10`), 비진입 노드(`k ≥ 1`) 평문 `y` 생략(1-hop 우선 측정 `D11`), 와이어 포맷 v2/v3 호환(`FLAG_CHAOS`), `INV-C1` 노드 0 이전 시드 혼합(`register.ts`/`prepared.ts` 순서 고정), 함수 단위 `MESH_JUMP`/`CHAOS_JUMP` 상호 배타 및 **5축 검증 게이트(자동 DCE/슬라이싱 저항·이식 방어, 무상태·동시성·왕복·패리티, 핫 루프 정적+동적 0건, 패커 v2/v3·변조 거부·선택 모드 재배치·2시드 변이, 크기 게이트·worst-case·`fast` golden hash)**.
  - **M2.4 (`NodePool` — `P2-2`, `D12`~`D14` 확정, 구현 완료 2026-12-03, [IR.md §4.13](./IR.md))**: `runtime/pool.ts` 단일 TS 소스, `code-only` 실링 + 실링 후 암호문 `INV-C1` 다이제스트 확정(`relocateFunctionIds`·`validateProgram` 이후 실링, 분석/검증은 `unsealNodeCode` 경유), 0→지연 비파괴 스폰, 노드 단위 `pins: number` 수명 관리(자기 점프 생략, `acquire→커서→release` 원자적 전이, 비동기 폐기 `releaseExecution` 일괄 회수, `pins === 0` LRU `fill(0)` Wipe, soft-cap 일시 초과, `ensureNode` 불변식), 프리셋 기본 `maxResidentNodes = 4` (`balanced`/`hardened`, `fast` 비활성·literal golden 불변), **Pre-1.0 단일 와이어 포맷 `version = 4`**(`NODE_FLAG_SEALED = 8`, 구버전 v2/v3 분기 제거) 및 **4축 검증 게이트**. *(노드별 ISA opcode 치환 LUT 및 `data` 키 블라인딩/`control` 핸들러 컴포저는 `D12 (a)`로 별도 후속 단계로 분리.)*
  - **M2.5 (양방향 `env` 브릿지 & `G-2` 3축 종결 — `P2-9`, `D15`~`D17` 확정, 구현 완료, [IR.md §4.14](./IR.md))**: 계약 범위는 **ESM/`"use strict"`**(selective 타깃은 항상 strict 모듈로 lowering, sloppy 차이는 `RUNTIME_CONTRACT` §3.1). `ScopeGraph` 확인 외부 바인딩 전용 `env` 라이브 getter/setter 브릿지(`Object.create(null)` + `configurable: false, enumerable: true` + 화살표 접근자 `A2`, `assignable` 분류 — `const`/`import`/strict `arguments`/`function-name`/`class` 내부 이름 불변 + sloppy 여부 무관 `TypeError("Assignment to constant variable.")` `A6`, 화살표 외부 `arguments`/`this` 불투명 값 전달 + `const __vmify_factory = () => (${stripped})` 형태 고정 `A1`, `STUB_LOCAL_RESERVED`/`TOP_LEVEL_RUNTIME_BINDINGS` 분리 및 `prepareIR`의 `runtimeFnName` 충돌 회피 `A3`, 인플레이스 스텁 생성 `A4`, 외부 TDZ·`typeof` 차등 `A5`, 타깃 범위를 감싸는 `with`/타깃 서브트리 직접 `eval` 거부), `PreparedModule` `schemaVersion: 2`(`capturedOuter: { name, assignable }[]`, 정렬, `runtimeFnName`, v1 거부 `D15`), 기본 `K` 유지 + 기본 설정은 미방문 노드 보장 + `nodeCount = 8..12` CI LRU 게이트(`D16`), `G-2` 3축 최종 검증(`compute` 핫 노드 무회귀 상한 + **프리셋 벤치 하네스 추가** + `synthesizeFromIR` `p50`/`p95` + selective 스텁 크기 픽스처, 구간별 2시드 해밍 거리·동일 시드 결정성·핸들러 비중복률·평문 프로퍼티 키 비회귀 기준선 스냅샷 `D17`; 임계값은 1차 실측으로 확정 — `balanced` `k-int-hash ≤ 21.0 ns/op`·`k-array-scan ≤ 24.5 ns/op`, `p95 ≤ 4 ms`, selective `min+gzip ≤ 6 KB`, 해밍 40%/30%). 2단계 `prepareIR`/`synthesizeFromIR` 경로는 `M2.1c`에서 완료되어 `M2.5` 범위에서 제외한다.
- **Phase 2.5 (`G-2.5`) — `StackBackend` 플러그인 편입 *(보류 / Deferred, 2026-12-03)***
  - **결정**: `StackBackend` 9-opcode 하이브리드 스택 ISA(`D19`~`D23`)는 영구 ISA·스케줄러 유지보수 비용 대비 보안·AI 저항성 편익이 낮아 단독 구현을 보류하고 **Phase 3(`G-3`)로 직행**한다([ADR-0006](./adr/0006-stack-backend-and-mesh-plugin.md), [IR.md §4.15](./IR.md), [BENCH_GATES.md §3.5](./BENCH_GATES.md)). `D18`의 노드 단위 파이프라인 배선(`compileMeshFunction` → 백엔드/노드 리라이트 훅)만 Phase 3 기반으로 흡수한다.
- **Phase 3 (`G-3`) — 다형성·변형성 엔진 & AI 저항성 심화 *(설계 확정 2026-12-04, `D24`~`D31`, 구현 완료 — [ADR-0007](./adr/0007-phase3-polymorphic-mesh-and-chaos-v2.md), [IR.md §4.16](./IR.md), [BENCH_GATES.md §3.6](./BENCH_GATES.md))***
  - **M3.0 (레지스트리 & 4단계 `MeshPipeline` 구조화 — `D24`~`D26`, 구현 완료 2026-12-04)**: 1파일 완결 `ChaosEnginePlugin` + `ChaosEngineRegistry` + 자동 `runVm`↔standalone 패리티 하네스, 4단계 타입드 `MeshPipeline`(`IRPass` → `NodePass` → `EdgePass` → `FinalizePass`, `D18` 노드 리라이트 훅 흡수, `ProgramAnalysis` 주입), 중첩 선언적 `MeshProfileOverride`(`ObfuscateOptions.profile`·`metadata.profile`, `fast` 불변, `seal && !integrity` 거부). 기존 전체 스위트(35개 파일, 922건) 및 `fast` golden 무회귀.
  - **M3.1 (엔진별 ISA 치환 · 키/문자열 블라인딩 · 와이어 v5 — `D27`, `D28`, 구현 완료 2026-12-04)**: 엔진별 시드 치환 `case` 라벨 + 팔 셔플(핫 루프 `0 ns/op`), 상수 풀 문자열·프로퍼티 키 블라인딩(언팩/스폰 시 1회 디코드, `full` 노출 `0건`, `selective` 런타임/상수 풀 노출 `0건`), Pre-1.0 단일 와이어 `version = 5`(`TAG_BLINDED_STRING = 8`(UTF-16)/`9`(WTF-8), `keyBlindingMode` 선택, `fast` literal 불변·packed 1회 재고정).
  - **M3.2 (Chaos Canopy v2 & Kerckhoffs Judo 경계 얽힘 — `D29`, `M3.2a`~`M3.2c` 구현 완료 2026-12-04)**: `M3.2a` `3: CombinatorSpine`(`SKI+C`/`B`, `Int32Array` 제로 할당·정적 스텝 상한) + `M3.2b` `4: Constructive Invertible DAG`(구조적 전단사 증명 Atom Pool·2-adic T-함수 비트 단위 삼각 역산 + Boundary Melting, 시드별 JS AST 합성, `chaosPlans` sidecar) + `M3.2c` `_ch` `SlotFile` 기반 Kerckhoffs Judo(Cold 경계 순수 `Int32` 연산 3종 납치, **원본 블록 id/op index 기준 2-pass 재어셈블**과 원자적 폴백, 라우터 우회 시 비즈니스 출력 훼손 증명). `balanced` 엔진 풀에 `combinator-spine`, `hardened`에 5종과 `boundaryEntanglement` 기본 `true`를 배분한다.
  - **M3.3 (핫/콜드 분리 다형성 & `G-3` 종결 — `D30`, `D31`, 구현 완료 2026-12-04)**: 핫 블록 빌드 타임 동적 슈퍼오퍼(`DynamicSuperopSpec` 128..135 논리 예약·엔진별 256 전단사 치환, 단일 사용 중간 레지스터 로컬 임시 변수 접기·후행 `MOV` 병합, `VmProgram.superops` 단일 소스, IR 사이트 `(blockId, op index, sourceOps)`·pass B 재기준화, standalone 인라인 물리 `case`, `measureStandalonePreset`/`measureStandalonePair` 명령 수 `-16.7%`·`k-int-hash` `+5.1%`/`k-array-scan` `+14.1%` 벽시계 개선·체크섬 패리티 검증), `ADD_I32`/`SUB_I32`/`BIT_XOR` 핸들러 수준 경량 MBA(전 변형 타입/`Int32` 가드, `NaN`/`undefined`/소수/문자열/`BigInt`/`valueOf` 무영향), 전단사 ISA·MBA 보존 fallthrough 병합 핸들러(`W,R,R`/`W,R`/`W,C`/`W`), 5시드 시맨틱 + 3-노드 AST 슁글 가중 Jaccard(전체 `≤0.96`, 디스패처 `≤0.94`)/바이너리 섀넌 엔트로피(`≥ 7.0 bits/byte`) CI 게이트 + `packages/bench` 격리 Tier 1(`webcrack`) 회귀 코퍼스 리포트(CI 제외). `dynamicSuperops`는 `balanced`/`hardened`, MBA·병합 핸들러는 `hardened` 기본 ON.
- **Phase 4 (`G-4`) — 비동기성·파이버 인터리빙 + 3프리셋 완성 *(구현 완료 2026-12-04, `D32`~`D38` — [ADR-0008](./adr/0008-phase4-async-fiber-and-opt-in-hardening.md), [IR.md §4.17](./IR.md), [BENCH_GATES.md §3.7](./BENCH_GATES.md))***
  - **M4.0 (계약·프로필·옵션 배선)**: `MeshProfile`에 `asyncMeshHopping`/`asyncHopBudget`(`0..8`)/`fiberInterleaving`/`fiberSliceBudget`/`decoyRatio`/`perCallDecode`/`runtimeSynthesis`/`allowPreludeHop`/`tamperResponse`를 추가하고(`profile` 단일 정본, 최상위 별칭 충돌 거부), 당시 동작이 없던 필드는 마일스톤 태그와 함께 `RangeError`로 거부했다. wire v5 불변, `fast` golden 불변.
  - **M4.1 (`INV-T1~T4` 계약 스위트, 구현 완료 2026-12-04)**: 이미 구현된 `AWAIT` IR·`startAsync`/`resumeAsync`·standalone `_sa`/`_ra`를 계약으로 고정한다. 마이크로태스크 스냅샷, `finally` 로그·우선순위, 동기 throw vs async rejection, 콜백 재진입·`Promise.all`·재귀를 native/`runVm`/mesh `runVm`/standalone 4자 비교로 단정한다(`async-contract.test.ts`).
  - **M4.2 (비동기 메쉬 호핑, Mode B, 구현 완료 2026-12-04)**: `hardened` 기본 ON(호출당 상한 8), `balanced` opt-in. 첫 `await` 이전 hop 금지, `MESH_JUMP`/`CHAOS_JUMP` 경계에서만 **마이크로태스크 전용(`queueMicrotask`/`then`)**을 시드 교차 선택한다. 한 호출에서 이미 방문한 노드로의 전이는 hop하지 않아 핫 루프 back-edge hop이 0건이다. `runVm`·standalone 동일 hop 수·순서.
  - **M4.3 (동기 협력 파이버 + Decoy, 구현 완료 2026-12-04)**: Promise 없는 단일 비즈니스 동기 트램펄린 + maintenance/decoy 슬라이스 인터리빙(`128` VM 명령). `hardened` 기본 ON(`decoyRatio 0.35`), `balanced` opt-in(상한 `0.15`), `fast` 불가. safe point는 `MESH_JUMP`/`CHAOS_JUMP` 전이 직후 하나이며 런타임 `handlers` try-범위 안이면 건너뛴다. hot loop는 노드 경계를 넘지 않아 내부 safe point가 0건이고 wire v5는 불변이다. `runVm`·standalone 동일 슬라이스 수·회계.
  - **M4.4 (`perCallDecode` + Ref-Counted Wipe, 구현 완료 2026-12-04)**: opt-in 전용(`keyBlinding` 필요, `balanced`/`hardened` 허용). ON 시 packed `_u`/literal `_bs`가 블라인딩 레코드를 유지하고 `CallFrame.perCallKey` + 노드 로컬 LUT로 지연 디코드, 노드 전이·프레임 종료 시 LUT `fill(0)`, epoch `refCount`가 0일 때 잔여 LUT 전체 소거. `NodePool` pin/wipe와 독립이며 async 정지 프레임도 계수한다. `perCallStats`로 디코드 수·바이트·refCount를 계측한다.
  - **M4.5 (Opt-in 하드닝, 구현 완료 2026-12-04)**: Lv.2 `runtimeSynthesis`(세션/에폭 1회 `new Function`, CSP 기본 경로 제외, M4.5는 MBA 산술 핸들러 3종 합성, 차단 시 inline static 폴백 및 `synthesisMode: 'synthesized' | 'fallback-static'` 진단), `tamperResponse`(passive 기본 = 통제된 `RangeError`, degrade = 검증 무시·조용한 진행, trap = `debugger;` 후 `RangeError`; hardened 전용·상호 배타), `allowPreludeHop`(첫 `await` 이전 hop 명시 예외, `asyncMeshHopping` 필요).
  - **M4.6 (`G-4` 종결, 구현 완료 2026-12-04)**: 3프리셋 시맨틱·성능·저항성 게이트와 `reports/m4-gates.json`(wall clock·크기·fiber/hopping·CSP/tamper), `reports/m4-percall.json`(baseline 대비 per-call 비용·종료 상태)을 생성한다. `hardened` worst min+gzip `10,473 B`, decoy share `0.253`, `perCallDecode` 종료 `refCount 0`·`activeLuts 0`을 확인했다.
- **Phase 5 (`G-5`) — 브라우저 CSP 실증 & 번들러 플러그인 확장**
  - Playwright 기반 엄격 CSP 브라우저 테스트, Vite/Rollup/esbuild 플러그인 패키지, 자동 LLM 평가 하네스 확장.
  - `WasmBackend`는 **CSP 완화 환경 전용 옵션**으로 둔다. WebAssembly는 `'wasm-unsafe-eval'` 없이는 차단되므로([PHASE1_SPIKE.md](./PHASE1_SPIKE.md) §6), 엄격 CSP 기본 경로에서는 사용할 수 없다.
- **v2 아키텍처 전환 — Canonical IR 오라클·이종 ISA·위생적 JsAst·개방형 플러그인 *(설계 확정 2026-12-04, `D39`~`D44` — [ADR-0009](./adr/0009-v2-architecture-and-migration.md))***
  - `V2-0`(안전망·핫픽스, 구현 완료 2026-12-04) → `V2-1`(`ir/spec`·`ir/oracle`·`js-ast`) → `V2-2`(단일 `ModuleIR`·`graph`) → `V2-3`(`pipeline`·`arch/register`, `fast` 개통) → `V2-4a`(네이티브 arm·훅·superop) → `V2-4b`(mesh·slot) → `V2-4c`(ISA·key blinding·packed) → `V2-4d`(chaos·integrity·`balanced` 컷오버) → `V2-5`(`hardened` 플러그인) → `V2-6`(레거시 삭제) → `V2-7`(동적 프리셋·이종 ISA 파일럿)까지 완료했다.
  - 공개 진입점과 프리셋 이름은 유지하되 v1 wire와 `PreparedModule` v2 스키마, 레거시 내부 인터페이스는 폐기했다. 마이그레이션은 가산적으로 수행하고 `V2-6`에서 레거시 경로를 삭제했으며, Wire는 `V2-8c`에서 v6으로 올렸다.
- **`V2-8` Anti-AI 하드닝 — 3대 진화 축·7대 방어 메커니즘 *(설계 정본: [vmify_v2_anti_ai_hardening_design_final.md](./vmify_v2_anti_ai_hardening_design_final.md))***
  - `V2-8a`(0-Intrinsic 보안 코어·문자 팔레트·디스패처 토폴로지), `V2-8b`(엔진 독립 오퍼랜드 순열·콜드 슈퍼오퍼 `136..143`·온도 기반 파티셔닝·`_d0.._d{N-1}` 슬라이스 디스패처), `V2-8c`(비분리형 카오스 2-레인·Rolling Fetch·Silent Poisoning), `V2-8d`(도메인 인코딩 핫 루프), `V2-8e`(2계층 상태 가역형 파이버 디코이), `V2-8f`(`features/*` 수직 플러그인화), `V2-8g`(AI Red-Team 하네스)를 완료했다. Wire는 v6이다.
  - `V2-8g`(AI Red-Team 벤치마크 하네스)를 완료했다 — 4종 타깃, 정적 실패율·동적 슬롯 불일치율·변조 오답률 측정, `reports/v2-8g-redteam.json` 고정. `V2-9`(이종 ISA `StackArch`/`SubleqArch`, `NODE_FLAG_ARCH`)는 보류(Deferred) 상태다.
