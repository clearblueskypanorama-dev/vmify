# Phase 2 설계 검토 (Round 3)

**심각도**: [CRITIQUE.md §0](../CRITIQUE.md) 정의를 그대로 쓴다 (`C`/`H`/`M`/`L`).
**상태**: 11건 등록 — 전건 `반영` (`P2-1`~`P2-11`, 2026-12-02 설계 문서 반영 완료). 구성: **C 3 / H 5 / M 3**. 마일스톤 `M2.0`~`M2.5` 재정렬은 채택됨.
**대상**:
- [ADR-0005](../adr/0005-role-archetypes-and-chaos-canopy.md) (역할 아키타입·혼돈의 수풀·동적 노드 풀·2단계 API) — 작업 트리 개정안
- [SPEC.md](../SPEC.md) §2 표, §3 다이어그램·§3.1, §4 프리셋 표, Phase 2 절 — 작업 트리 개정안
- [BENCH_GATES.md](../BENCH_GATES.md) `G-2` 행 — 작업 트리 개정안
- [THREAT_MODEL.md](../THREAT_MODEL.md) §4.1 — 작업 트리 개정안
- 현재 구현 산출물: `packages/core/src/ir/types.ts`, `packages/core/src/runtime/`, `packages/core/src/backends/`, `packages/core/src/mesh/index.ts`, `packages/core/dist`

**방법**: 문서 간 정합성, 노드 경계 시맨틱, 런타임 계약(`INV-C1`/`INV-T1`/`INV-T2`) 대조, 크기 실측 1건.

---

## 1. 총평

ADR-0005의 방향은 타당하다. 고정 노드 수와 단순 Hot/Cold 이분법의 한계를 정확히 진단했고, **물리 템플릿(소수) × 논리 노드(다수)** 분리로 크기 예산과 다형성을 동시에 노린 것은 Phase 1의 실패 지점(스위치 복제 → 20~40KB)을 정면으로 회피하는 설계다. 사이드카 라우터로 혼돈 VM을 끼워 넣되 **경계 순수 연산만** 수행하도록 제한한 것도 `INV-T2`와 충돌하지 않는 옳은 경계다.

문제는 "아이디어"가 아니라 **Phase 1 구현물과 Phase 2 설계 사이의 접합부**다. Phase 1은 함수당 단일 코드 버퍼·단일 pc 공간을 전제로 완성되었고, Phase 2 설계는 그 전제를 바꾸는데 **바뀐 전제가 깨뜨리는 참조 5종과 노드 수명 규칙이 ADR에 없다.** 아래 C 2건이 그 접합부다.

### 유지해야 할 강점

| 항목 | 이유 |
| :--- | :--- |
| **물리 템플릿 / 논리 노드 분리** | 노드 수를 늘려도 번들 크기가 선형으로 늘지 않는 유일한 구조. 이 분리를 깨면 Phase 1의 실패가 재현된다 |
| **경계 순수 연산 한정** | 혼돈 VM이 예외·강제변환을 건드리지 않으므로 `INV-T2`·JS 시맨틱 위험이 0에 가깝다 |
| **핫 루프 내 혼돈 진입 금지** | `G-1` 기준선(`k-int-hash` 12.46 ns/op)을 지키는 유일한 방어선 |
| **`INV-C1` DAG 키 + 지연 스폰** | 경로 비의존 키와 수요 기반 스폰은 양립 가능. Phase 0 결정과 일관 |
| **`prepareIR` / `synthesizeFromIR` 분리** | 빌드 1회 + 시드당 재합성은 2단계 서버 합성 경로의 전제 |

---

## 2. 지적 요약

| ID | 심각도 | 요지 | 상태 |
| :--- | :--- | :--- | :--- |
| **P2-1** | **C** | 노드 경계를 넘는 블록 참조 5종의 재작성 규칙 부재. `MESH_JUMP`는 선언만 있고 emit/핸들러가 없다 | 반영 ([IR.md §4.7](../IR.md), `M2.0`) |
| **P2-2** | **C** | `NodePool` 퇴거는 **노드 단위** 수명인데 계약의 `refCount`는 **에폭 단위**뿐이다. 정지 프레임이 참조하는 노드의 pin 규칙이 없다 | 반영 (`(a)` 노드 pin, [RUNTIME_CONTRACT.md §2.4](../RUNTIME_CONTRACT.md)) |
| **P2-3** | H | 혼돈 VM이 실행 간 상태(`acc`, 링 큐 내용)를 보유하면 Wipe·재스폰·동시 실행에서 시맨틱이 변한다 | 반영 (교차 1회용 무상태, [ADR-0005 §2-4](../adr/0005-role-archetypes-and-chaos-canopy.md)) |
| **P2-4** | H | 엔진을 공유하면 노드 간 차이는 **데이터뿐**이다. 그 귀결과 `fast` 노드 수(2~8) 주장이 충돌한다 | 반영 (데이터 한정·`fast` 1~2, [ADR-0005 §3](../adr/0005-role-archetypes-and-chaos-canopy.md)) |
| **P2-5** | H | 아키타입 4종 고정은 `fast ≤ 5KB` 예산과 충돌한다. 현재 런타임이 이미 gzip 1,805 B다 | 반영 (프리셋 유도, [ADR-0005 §1](../adr/0005-role-archetypes-and-chaos-canopy.md)) |
| **P2-6** | H | `synthesizeFromIR`의 결정성 계약(패스별 서브시드, `PreparedModule` 직렬화)이 없다. 2시드 해밍 게이트의 전제가 걸려 있다 | 반영 ([ADR-0005 §4](../adr/0005-role-archetypes-and-chaos-canopy.md), `M2.1`) |
| **P2-7** | M | 측정기는 `packages/bench`에 있으나 `obfuscate` 산출물·프리셋 상한에 연결되지 않았다 | 반영 ([BENCH_GATES.md §3.3](../BENCH_GATES.md), `M2.1`) |
| **P2-8** | M | `Lv.1/2/3`(ADR-0001)과 `Lv.A/B/C`(ADR-0005) 두 체계가 같은 표에서 혼용된다 | 반영 (`Lv.A/B/C` 폐기·설명적 명칭 통일) |
| **P2-9** | M | `env` 라이브 getter 브리지가 미해결 식별자·`delete`/`typeof`/`in`에서 네이티브와 달라진다 | 반영 ([IR.md §4.4](../IR.md), `M2.5`) |
| **P2-10** | H | 아키타입 담당 연산이 `OPS` 87 + `IrOp` 전용 4 + `IrTerminator` 7의 완전 분할이 아니었다. `fast`는 `control` 없이 `CALL`/`RET`/`MESH_JUMP`를 실행할 수 없었다 | 반영 ([IR.md §4.7·§4.8](../IR.md), [ADR-0005 §1](../adr/0005-role-archetypes-and-chaos-canopy.md), `M2.2`) |
| **P2-11** | **C** | `REQUIRE_OBJECT`를 `async`에 배정했으나 동기 `for-of` close에서도 emit된다. `balanced`에는 `async` 엔진이 없어 기본 프리셋에서 미정의 핸들러가 된다 | 반영 (`control`로 이동 + superset 의무화, [IR.md §4.7·§4.8](../IR.md)) |

---

## 3. 상세

### P2-1. 노드 경계를 넘는 블록 참조 5종 — 재작성 규칙 부재

**심각도**: C · **상태**: 반영 (2026-12-02)

**근거**: `packages/core/src/ir/types.ts:101`, `:115-121`; `packages/core/src/mesh/index.ts:1-2`; `docs/IR.md:150`; `packages/core/src/backends/superops.ts:189-193`

**증상**

Phase 1의 IR·백엔드는 **함수당 단일 코드 버퍼와 단일 pc 공간**을 전제로 완성됐다. Phase 2는 이 전제를 노드별 코드 슬라이스로 바꾸는데, 블록을 가리키는 참조가 5종이라 단순 블록 배정으로는 시맨틱이 깨진다.

| 참조 | 현재 형태 | 경계를 넘을 때 필요한 것 |
| :--- | :--- | :--- |
| `JMP` / `JMP_IF_FALSE` 타깃 | block id | 타 노드 블록이면 `MESH_JUMP`로 승격 |
| `ExceptionEntry` | `tryStart/End/Catch/Finally` **block 기반** | 노드별 부분 테이블로 분할. 핸들러가 타 노드면 진입 액션 |
| `finally` 완료 스택 | `targetBlock` / `resumeEntry`(block) | `(nodeId, block)` 쌍으로 확장 |
| `AWAIT` | `resumeBlock`(block) | `(nodeId, block)` + 정지 중 노드 pin |
| `CALL` 반환 | `caller.slots[frame.retDst]` (`vm.ts:868`) | **안전**. 프레임마다 독립 `slots` 배열이라 π는 프레임 단위로 일관 |

현재 `MESH_JUMP`는 `IrTerminator`에 선언만 있고, `src/mesh/index.ts`는 `export {}` 한 줄이며, register 백엔드·런타임 어디에도 emit/handler가 없다. `superops.ts`는 개수만 센다. 즉 Phase 2의 본체인 "메쉬 배선"은 **아직 시작되지 않았고, 설계 문서에도 재작성 규칙이 없다.**

특히 `try` 범위가 노드 경계를 가로지르면:
1. 예외 테이블이 부분 구간을 놓쳐 `catch`가 실행되지 않거나,
2. `finally` 복귀가 다른 노드의 pc로 점프해 잘못된 명령을 실행한다.

두 경우 모두 **예외 경로에서만** 나타나 차등 테스트의 정상 경로로는 잡히지 않는다.

**봉합안**

1. 파티셔닝 단위를 블록이 아니라 **edge-closed region**으로 정의한다. region은 단일 진입이고, 모든 exit가 terminator(분기·반환·예외)로 끝나며, `try`/`catch`/`finally`와 `await` 재개 지점을 **내부에 닫아**야 한다.
2. region이 닫히지 않는 경우의 fallback을 명시한다: 핸들러 블록 복제, 또는 해당 함수 전체를 단일 노드에 강제.
3. 경계 참조 5종의 재작성 표를 IR.md에 추가하고, `MESH_JUMP`의 피연산자를 `(targetNodeId, targetBlock)`에서 **`(nodeId, pc)`**로 확정한다(`stateHint`는 예약 유지 또는 삭제).
4. `G-2` 진입 전에 **2노드 메쉬 + 교차 JMP/예외/finally/await 코퍼스**를 선행 조건으로 둔다.

**반영 결과 (2026-12-02)**: [IR.md §3.5·§4.7](../IR.md)에 edge-closed region 분할·fallback·블록 참조 5종 재작성 표(`CALL` 반환 시 `caller.nodeId`/`caller.pc` 동시 복원 포함) 및 `MESH_JUMP(nodeId, pc)` 확정을 반영하고, [SPEC.md §5](../SPEC.md)에 `M2.0` 선행 게이트를 신설했다.

---

### P2-2. `NodePool` 퇴거는 노드 단위인데 pin 규칙은 에폭 단위뿐이다

**심각도**: C · **상태**: 반영 (2026-12-02)

**근거**: `docs/RUNTIME_CONTRACT.md:91-97`(에폭 `refCount`), `:62`/`:73`(`CallFrame.nodeId`/`epochId`), ADR-0005 §3

**증상**

계약의 `refCount`는 **에폭 캐시 엔트리**의 수명을 보호한다. `NodePool`의 LRU 퇴거는 **논리 노드** 수명이라는 새 축인데, 이 축의 pin 규칙이 없다.

`await`로 정지한 프레임은 실행 중이 아니지만 `(nodeId, pc)`를 보유한다. 이 프레임이 참조하는 노드가 `refCount === 0`으로 보여 퇴거·`fill(0)` Wipe되면:

- 재개 시 `pc`가 가리키는 슬라이스가 사라져 있다. `INV-C1` 키가 결정적이라 재스폰으로 복원은 되지만,
- 재개 경로에 **강제 재스폰**이 없다면 복호화되지 않은 버퍼를 실행한다.
- `maxResidentNodes` 하에서는 정지 프레임이 많은 노드를 흩어 참조할 때 스래싱이 발생한다.

`CRITIQUE.md` N-10과 §2.3은 "정지 프레임도 `refCount`에 포함"을 이미 정했지만, 그 대상은 **에폭**이다. 노드 축에는 대응 문장이 없다.

**봉합안** (택 1)

- **(a) 노드 pin**: `NodePool` 엔트리에 `pins: number`를 두고, 프레임 진입 시 `++`, 반환·예외 종료 시 `--`, `await` 정지 중에는 유지. `pins === 0 && refCount === 0`일 때만 퇴거.
- **(b) 무상태 파생물**: "노드는 `(H, 슬라이스)`의 순수 파생물이므로 퇴거는 시맨틱에 영향이 없고, 재개 경로는 항상 재스폰을 거친다"를 계약에 명문화하고, 재개마다 재스폰 비용을 측정값으로 제시.

`hardened`의 `perCallDecode`(INV-C1 §3)와 상호작용도 함께 적어야 한다. 호출 단위 키는 `CallFrame`에만 저장되므로 노드 퇴거와 무관하다는 점을 한 줄로 확인한다.

**반영 결과 (2026-12-02)**: **(a) 노드 pin + soft-cap 초과 허용** 채택. [RUNTIME_CONTRACT.md §1·§2.4](../RUNTIME_CONTRACT.md)와 [ADR-0005 §3](../adr/0005-role-archetypes-and-chaos-canopy.md)에 `pins: number` 증감·`pins === 0` 퇴거·soft-cap 초과 허용·재개 시 `ensureNode()` 확인 및 `perCallDecode` `CallFrame` 격리를 명문화했다.

---

### P2-3. 혼돈 VM의 실행 간 상태 보유

**심각도**: H · **상태**: 반영 (2026-12-02)

**근거**: ADR-0005 §2-3(`RingQueue-VM`, `SwapMix-VM`), 특히 "매 명령이 두 슬롯을 스왑함과 동시에 숨겨진 누산기 `acc`를 비선형 갱신"

**증상**

`acc`나 링 큐의 잔여 내용이 **노드 인스턴스에 남는 상태**라면 다음이 모두 깨진다.

1. LRU Wipe 후 재스폰 시 초기 상태가 달라져 라우팅 결과가 바뀐다.
2. `Promise.all`로 두 실행이 같은 노드를 교차하면 `acc`가 섞인다.
3. 같은 입력을 두 번 실행했을 때 결과가 달라져 **차등 테스트가 비결정적**이 된다.

ADR 문구는 상태 보유를 암시하지만, "교차 1회용"인지 "노드 수명 동안 유지"인지 명시하지 않는다.

**봉합안**

혼돈 VM의 상태를 **교차 1회용으로 한정**한다. 진입 시 `opaqueTicket`에서 초기 상태를 유도하고, `(nextNodeId, nextPc)`와 재배치된 슬롯을 반환한 뒤 상태를 폐기한다. 노드 인스턴스에 실행 간 상태를 두는 것을 **금지**한다고 ADR §2-4 불변식에 적는다. 이렇게 하면 P2-2의 (b)안과도 정합한다.

**반영 결과 (2026-12-02)**: [ADR-0005 §2-3·§2-4](../adr/0005-role-archetypes-and-chaos-canopy.md), [SPEC.md §3.1](../SPEC.md), [THREAT_MODEL.md §4.1](../THREAT_MODEL.md)에 혼돈 VM 교차 1회용 무상태 불변식과 인스턴스 상태 보유 금지를 반영했다.

---

### P2-4. 엔진 공유의 귀결 — 노드 간 차이는 데이터뿐

**심각도**: H · **상태**: 반영 (2026-12-02)

**근거**: ADR-0005 §1·§3, SPEC §4 프리셋 표(`fast` 2~8 노드), ADR-0005 §2-4(`fast` 단일 `π_fn`)

**증상**

물리 템플릿을 공유하는 결정은 옳다. 그러나 그 귀결을 문서가 인정하지 않는다.

- 아키타입당 `switch`는 **1개**다. 노드별 차이는 `π_k`, opcode 치환표, 복호화된 슬라이스로 모두 **데이터**다. 따라서 노드를 늘려도 정적 분석 저항은 "데이터 다양성"까지만 올라가고 코드 형태는 동일하다.
- `fast`가 단일 `π_fn`을 공유한다면, 노드를 8개로 늘려도 얻는 것이 없고 `MESH_JUMP`·라우팅만 추가된다. "2~8"의 상한 8은 근거가 없다.
- `K`를 "코드 크기에 비례해 자동 결정"한다고만 적으면 구현자가 임의 상수를 고른다.

**봉합안**

1. "노드 간 **코드** 차이는 금지하고, 차이는 데이터(π·치환표·슬라이스)로 한정한다"를 명시한다. 이 문장이 20~40KB 복제를 막는 실제 규칙이다.
2. `fast`는 **1~2 노드**로 하향한다. `balanced`/`hardened`에서만 `K`를 확대한다.
3. `K` 산정은 M2 측정 후 확정하되, **옵션 상한**(`nodeCount`)만 먼저 노출하고 자동 결정식은 측정 근거와 함께 뒤에 넣는다.

**반영 결과 (2026-12-02)**: [ADR-0005 §3](../adr/0005-role-archetypes-and-chaos-canopy.md) 및 [SPEC.md §3.1·§4.1](../SPEC.md)에 데이터 차이 한정 규칙, `fast` `1~2` 노드 하향, `nodeCount` 상한 우선 노출 및 M2 실측 후 `K` 자동 결정식 확정을 반영했다.

---

### P2-5. 아키타입 4종 고정은 `fast` 크기 예산과 충돌한다

**심각도**: H · **상태**: 반영 (2026-12-02)

**근거**: 실측(2026-12-02), `docs/BENCH_GATES.md` `G-2` 행, SPEC §4 (`fast ≤ 5KB`)

**실측**

```text
환경: Node v26.13.0, packages/core/dist (commit 51bef94)
입력: function main(n){let s=0;for(let i=0;i<n;i++){s=(s*31+i)|0}return s} globalThis.main=main;
모드: full, sourceType: module

fast      raw 5,113 B / gzip 1,805 B
balanced  raw 5,113 B / gzip 1,805 B   ← 프리셋 차등 아직 없음
hardened  raw 5,113 B / gzip 1,805 B
```

**증상**

`fast ≤ 5KB min+gzip` 예산에서 **이미 1.8KB를 소진**했다. 여기에 `compute`/`data`/`control`/`async` 4개 엔진 + `RingQueue`/`SwapMix` + 라우터 + `NodePool` + Lv.A 컴포저를 더하면 `fast`는 확실히 초과한다. ADR §1은 4종을 고정 집합으로 서술한다.

**봉합안**

**아키타입 집합을 프리셋에서 유도**한다. ADR §1 표에 "프리셋별 포함" 열을 추가한다.

| 프리셋 | 아키타입 | 혼돈 |
| :--- | :--- | :--- |
| `fast` | `compute`만 | 0-hop |
| `balanced` | `compute` + `data` + `control` | 경계 1-hop |
| `hardened` | 4종 | 1~3-hop |

`async`는 `isAsync` 함수가 실제로 존재할 때만 트리셰이킹한다(ADR에 이미 있는 규칙을 나머지에도 적용). 프리셋별 예산을 기능 단위로 분해한 표는 M2.1에서 확정한다.

**반영 결과 (2026-12-02)**: [ADR-0005 §1](../adr/0005-role-archetypes-and-chaos-canopy.md), [SPEC.md §1·§3.1·§4.1](../SPEC.md), [BENCH_GATES.md §3.2](../BENCH_GATES.md)에 프리셋 유도 아키타입(`fast`: `compute` 단일 / `balanced`: 3종 / `hardened`: 4종, IR 트리셰이킹)과 Phase 1 기준선(`gzip 1,805 B`)을 반영했다.

**M2.2 구현 결과 (2026-12-03)**: `fast`는 **단일 통합 엔진**(모든 사용 opcode를 하나의 `switch`에 트리셰이킹)으로 정정했고, `mesh/archetypes.ts`의 93개 서로소 분할 + `archetypes.test.ts`가 누락·중복을 빌드 실패로 만든다. 각 노드 엔진은 배정 노드들의 사용 opcode **합집합**을 포함하며, `mesh-engine.test.ts`가 `engine id → 핸들러 집합 ⊇ 노드 사용 opcode`를 검사한다.

---

### P2-6. `synthesizeFromIR`의 결정성 계약 부재

**심각도**: H · **상태**: 반영 (2026-12-02)

**근거**: ADR-0005 §4, `G-2` 검증 축("서로 다른 2시드 간 바이트코드 해밍 거리"), SPEC §2 표

**증상**

1. **서브시드 유도가 없으면** 패스를 하나 추가할 때마다 PRNG 스트림이 밀려 같은 시드의 산출물이 통째로 바뀐다. 그러면 2시드 해밍 거리·핸들러 비중복률 리포트의 **과거 측정값이 전부 비교 불가**가 된다.
2. **`PreparedModule` 직렬화 스키마가 없다.** JSON 왕복이 안 되는 값(스코프 그래프의 부모 참조 등)이 섞이면 서버/엣지 Lv.C 경로가 런타임에 깨진다.
3. `obfuscate = synthesizeFromIR(prepareIR(...))`라고 정의했지만, 두 단계가 **같은 옵션 부분집합**을 받는지(프리셋·시드는 후자, 소스 타입·타겟 선택자는 전자) 경계가 없다.

**봉합안**

1. `seed → passName` 유도로 **패스별 독립 서브시드**를 쓴다. 패스 추가가 다른 패스의 스트림을 밀지 않는다.
2. `PreparedModule`에 `schemaVersion`을 넣고, **JSON 왕복 + 재합성 바이트 동일성** 테스트를 M2.1에 둔다.
3. 옵션 분담표를 ADR에 추가한다: `prepareIR`(sourceType, mode, selector, maxCallDepth) / `synthesizeFromIR`(seed, preset, nodeCount, packaging).

**반영 결과 (2026-12-02)**: [ADR-0005 §4](../adr/0005-role-archetypes-and-chaos-canopy.md) 및 [SPEC.md §5](../SPEC.md)(`M2.1`)에 `deriveSubSeed(seed, passName)`, `PreparedModule` `schemaVersion: 1` + JSON 왕복 바이트 동일성 테스트, 옵션 분담표를 추가했다.

---

### P2-7. 크기 게이트 미연결

**심각도**: M · **상태**: 반영 (2026-12-02)

**근거**: `packages/bench/src/size.ts:18-60`(측정기 존재, `gzipSync(level 9)`), `packages/bench/test/harness.test.ts:44-60`(합성 픽스처로만 검사), `packages/core/test/obfuscate.test.ts`(`usedOpcodes`·`blockOffsets` 존재만 검사)

**증상**

측정기는 이미 있다. 문제는 **게이트에 연결되어 있지 않다**는 점이다.

1. `size.ts`는 `packages/bench`에만 있고 `packages/core`는 의존하지 않는다. 따라서 `obfuscate()` 산출물을 재는 경로가 없다.
2. `harness.test.ts`는 손으로 만든 문자열 3개로 측정기 자체만 검증한다. 실제 산출물·프리셋과 무관하다.
3. 프리셋별 상한(`fast ≤ 5KB` 등)을 단정하는 테스트가 없다.

결과적으로 P2-5의 예산 초과는 **측정하지 않으면 발견되지 않는다.**

**봉합안**

`measureCodeSize`를 bench 전용에서 꺼내 공용 유틸로 승격하거나, `packages/core/test`에서 동일 로직을 재사용한다. `obfuscate()` 결과를 고정 픽스처 3종(빈 모듈 / 소형 함수 1개 / 중형 모듈)으로 측정해 **런타임 고정비와 프로그램 크기를 분리 보고**하고, 프리셋별 상한을 단정문으로 건다. 현재 값(`raw 5,113 B / min+gzip 1,805 B`)을 기준선으로 기록한다.

**반영 결과 (2026-12-02)**: [BENCH_GATES.md §3.2·§3.3·§4](../BENCH_GATES.md) 및 [SPEC.md §5](../SPEC.md)(`M2.1`)에 기준선(`raw 5,113 B / min+gzip 1,805 B`) 기록, 고정 픽스처 3종 분리 보고 및 프리셋 상한 단정문 연결 규약을 반영했다.

---

### P2-8. `Lv` 두 체계 혼용

**심각도**: M · **상태**: 반영 (2026-12-02)

**근거**: SPEC §2 표·Phase 2 절(`Lv.1`/`Lv.2`/`Lv.3` + `Lv.A`/`Lv.B`/`Lv.C`), ADR-0001 §3, ADR-0005 §1·§4

**증상**

ADR-0001은 `Lv.1`(동적 팩토리) / `Lv.2`(`new Function`) / `Lv.3`(불변 지문 체인)을 정의했다. ADR-0005는 `Lv.A`(동적 핸들러 테이블 컴포저) / `Lv.B`(키 블라인딩) / `Lv.C`(서버 합성)를 새로 도입했는데, SPEC 한 표 안에 두 체계가 같이 나온다. 어느 쪽이 상위 개념인지, `Lv.C`가 `Lv.2`를 대체하는지 병존하는지 읽어서는 알 수 없다.

**봉합안**

ADR-0005에 매핑표를 넣거나, 새 체계를 폐기하고 기존 `Lv.1/2/3` + 파생 이름(`Lv.3a` 등)으로 통일한다. SPEC §2 표는 한 체계만 쓴다.

**반영 결과 (2026-12-02)**: `Lv.A/B/C` 라벨을 전면 폐기하고 `Lv.1/2/3`(동적 인스턴스화 단계)만 유지, 아키타입/합성 기법은 설명적 명칭(**핸들러 컴포저**, **키 블라인딩 스트림**, **2단계 서버 합성**)으로 [ADR-0005](../adr/0005-role-archetypes-and-chaos-canopy.md), [SPEC.md](../SPEC.md), [THREAT_MODEL.md](../THREAT_MODEL.md) 전체를 통일했다.

---

### P2-9. `env` 라이브 getter 브리지의 경계

**심각도**: M · **상태**: 반영 (2026-12-02)

**근거**: ADR-0005 §5, `docs/IR.md` §4-4(네이티브 ↔ VM 클로저 경계), `docs/RUNTIME_CONTRACT.md` §3(ESM live binding)

**증상**

스텁이 `{ get x() { return x; }, set x(v) { x = v; } }`를 `env`로 넘기는 방식은 리라이트 리스크가 0이라 좋다. 다만:

1. **미해결 식별자**: 스코프 분석이 "외부 바인딩"으로 확정하지 못한 이름까지 `env.x`로 읽으면 `undefined`가 되어 `ReferenceError`가 사라진다. `typeof undeclared`는 `"undefined"`가 맞지만, `undeclared` 단독 참조는 `ReferenceError`여야 한다.
2. **`delete` / `typeof` / `in`**: accessor 객체로는 "프로퍼티 부재"를 표현할 수 없다. `delete env.x`는 조용히 `false`가 되고, `'x' in env`는 상시 `true`다.
3. **`var` 재선언·`arguments`**: 외부 함수의 `arguments`와 `var` 중복 선언이 `env`에 어떻게 반영되는지 없다.

**봉합안**

1. `env`는 **스코프 분석이 확인한 외부 바인딩에만** 사용하고, 미해결 이름은 기존 전역/샌드박스 경로로 보낸다. 이 규칙을 IR.md §4-4에 명시한다.
2. `delete`/`typeof`/`in`/`for-in` 중 지원하지 않는 것은 **명시적 미지원**으로 적고 lowering에서 거부한다. 지원하려면 `Proxy` 기반 `env`로 확정한다.
3. `const`는 setter 부재로 strict `TypeError`가 나는 것을 테스트로 고정한다.

**반영 결과 (2026-12-02)**: [IR.md §4.4](../IR.md) 및 [ADR-0005 §5](../adr/0005-role-archetypes-and-chaos-canopy.md)에 `ScopeGraph` 확정 외부 바인딩 전용 `env`, 미해결 이름의 전역/샌드박스 경로 유지, 외부 `arguments`/외부 `var` 재선언 충돌/`with`/직접 `eval` 명시적 미지원 거부, `const` strict `TypeError` 테스트 고정을 반영했다.

---

### P2-10. 아키타입 담당 연산의 완전 분할 부재 — `fast`가 `control` 없이 호출을 실행할 수 없다

**심각도**: H · **상태**: 반영 (2026-12-02)

**근거**: [ADR-0005 §1](../adr/0005-role-archetypes-and-chaos-canopy.md) 표·프리셋 요약(29~39행), [SPEC.md §4.1](../SPEC.md), `packages/core/src/isa/spec.ts`(OPS 87개), `packages/core/src/ir/types.ts:98-105`(terminator 7종)

**증상**

P2-4/P2-5에서 아키타입 집합을 프리셋에서 유도하도록 바꾸면서, **어떤 엔진이 어떤 명령을 실행하는지**가 닫히지 않았다.

1. **`fast`의 실행 공백**: `ADR-0005` §1 표는 `control`을 `balanced`/`hardened` 전용으로 두고 "미사용 시 제거"로 적는다. 그런데 `fast`는 `compute` 단일 통합 엔진이다. `CALL`·`CALL_METHOD`·`CALL_ARGS`·`NEW`·`MAKE_CLOSURE`·`RET`·`THROW`·`MESH_JUMP`는 `control` 소속이므로, **함수 호출이 하나라도 있는 코드를 `fast`로 컴파일하면 그 명령을 실행할 핸들러가 없다.** `fast`의 2 논리 노드 전환도 같은 이유로 불가능하다.
2. **미배정 terminator**: `RET`와 `END_FINALLY`는 어느 아키타입 행에도 없다. `RET`는 모든 함수가 반드시 실행하는 명령이다.
3. **표에 없는 opcode**: `MOV`·`CONST`, `LOAD_GLOBAL`·`STORE_GLOBAL`·`TYPEOF_GLOBAL`, `LOAD_UNINIT`·`CHECK_TDZ`, `GET_THIS`·`SET_THIS`·`NEW_TARGET`, `GET_ARGS`·`REST_ARGS`·`ARRAY_REST`·`OBJECT_REST`, `TYPEOF`, `INC`·`DEC`·`POST_INC`·`POST_DEC`가 아키타입 표에 나오지 않는다. 표가 예시임을 밝히지도 않는다.
4. **`async` 문구 모순**: "`hardened`는 4종(`async` 조건부)"이라 적어 4종 고정과 조건부 포함이 한 문장에 겹친다.

**영향**

M2.2 파티셔너가 opcode를 만날 때 배정 규칙이 없으면 임의 엔진에 넣게 되고, 산출물은 "특정 입력에서 미정의 핸들러"로 실패한다. 파티셔너 단위 테스트가 아니라 **컴파일된 산출물 실행**에서만 드러나므로, `G-2` 시맨틱 스위트에서야 발견된다.

**봉합안**

1. `fast` 정의를 **"단일 통합 레지스터 엔진 — 사용 opcode 전부를 한 스위치에"**로 바꾸고 `compute` 단일 표기를 삭제한다. Phase 1 엔진(= 현재 `gzip 1,805 B` 기준선)과 정합한다.
2. [IR.md](../IR.md)에 **`OPS` 87개 + `IrOp` 전용 4개 + `IrTerminator` 7종 전체 → 아키타입 매핑표**를 추가한다. "표에 없음"이 곧 "미배정"이 되지 않게 한다.
3. `packages/core/test/`에 커버리지 테스트를 둔다: `Op`의 모든 키와 `IrTerminator['op']` 전건이 **정확히 하나**의 아키타입에 배정되었는지 검사한다(ISA `assertNever`와 같은 방식). **`M2.2` 착수 조건**으로 건다.
4. `async` 문구를 정리한다: `hardened` 기본 포함, `isAsync` 부재 시 트리셰이킹, `fast`/`balanced`는 최소 비동기 브릿지만.

**반영 결과 (2026-12-02)**:
- `packages/core/src/isa/spec.ts`·`src/ir/types.ts` 키 순회 검증으로 정확한 서로소 분할 확정: `OPS`는 총 **87개(`id 0..86`, 54행에 `CALL_DIRECT`와 `JMP`가 같은 줄에 병기되어 줄 수 기준 86과 차이 발생)**이며 `IrTerminator` 교집합 5종(`JMP`/`JMP_IF_FALSE`/`RET`/`THROW`/`AWAIT`)을 `IrTerminator` 축에만 배치해 **비-종료 `OPS` 82 + `IrOp` 전용 4(`VOID`/`INSTANCEOF`/`GET_KEYS`/`NEW_TARGET`) + `IrTerminator` 7 = 서로소 93**(누락 0, 중복 0)을 [IR.md §4.8](../IR.md)에 확정했다(`LOAD`/`STORE`/`TYPEOF_GLOBAL`은 `control` 배치).
- [ADR-0005 §1](../adr/0005-role-archetypes-and-chaos-canopy.md)과 [IR.md §4.7](../IR.md)에 **핫 루프·region 응집용 superset 규칙**("(아키타입, 실제 사용 opcode) 쌍 단위 트리셰이킹")을 추가하고, `fast`를 "단일 통합 레지스터 엔진(사용 opcode 트리셰이킹)"으로, `async`를 "`hardened` 기본 포함·`isAsync` 부재 시 제거, `fast`/`balanced`는 `isAsync` 시 최소 브릿지"로 통일했다.
- [SPEC.md §5](../SPEC.md) `M2.2` 착수 조건에 `OPS` 전 키 + `IrTerminator['op']` 전건 1:1 아키타입 커버리지 테스트를 추가했다.

---

### P2-11. `REQUIRE_OBJECT`의 오분류 — `balanced`에서 동기 이터레이터 close가 실패한다

**심각도**: C · **상태**: 반영 (2026-12-02)

**근거**: `packages/core/src/ir/lower/iterators.ts:320-321`, [IR.md §4.8](../IR.md), [ADR-0005 §1](../adr/0005-role-archetypes-and-chaos-canopy.md), [SPEC.md §4.1](../SPEC.md)

**증상**

`REQUIRE_OBJECT`는 async 전용이 아니다. 이터레이터 close lowering은 다음처럼 **동기·비동기 공통 경로**에서 이 opcode를 emit한다.

```ts
const returned = isAsync ? ctx.awaitSlot(result) : result;
if (!ignoreErrors) ctx.emit({ op: 'REQUIRE_OBJECT', src: returned });
```

P2-10의 분할표는 이를 `async` 아키타입에 배정했고, `balanced`(기본값)는 `async` 엔진을 포함하지 않는다. 따라서 기본 프리셋에서 `for (const x of it) { … break; }`, `for await`가 아닌 동기 `for-of`의 `return`/본문 예외 close 경로가 **핸들러 없는 opcode**를 실행한다. M2.2 커버리지 테스트는 "정확히 하나의 아키타입에 배정"만 검사하므로 이 누락을 잡지 못한다.

유일한 방어였던 superset 규칙도 "추가 포함(**할 수 있다**)"으로 임의 규정되어 있어, 그대로 구현하면 기본 프리셋에서 흔한 패턴이 죽는다.

**봉합안**

1. `REQUIRE_OBJECT`를 `control`로 옮긴다. 이터레이터 close는 예외·언와인드 경로이고, `for-of`는 동기 코드다.
2. superset을 **의무**로 바꾼다: 각 노드 엔진은 배정된 블록이 쓰는 opcode 핸들러를 반드시 포함하며, §4.8은 엔진 내용의 상한이 아니다.

**반영 결과 (2026-12-02)**:
- [IR.md §4.8](../IR.md)에서 `REQUIRE_OBJECT`를 `control`로 이동했다(`control` 27 + 1 + 4 = **32**, `async` 0 + 0 + 1 = **1**, 합계 93 유지).
- [IR.md §4.7](../IR.md) §3과 [ADR-0005 §1](../adr/0005-role-archetypes-and-chaos-canopy.md)의 superset 규칙을 **의무**로 전환하고, "동기 코드가 `async` 소속 opcode를 쓰는 경우도 흡수한다"는 문장을 추가했다.
- `async` 아키타입의 담당 연산을 `AWAIT` 하나로 줄여 "동기 번들 크기 0 증가" 주장과 일치시켰다.

**M2.2 구현 결과 (2026-12-03)**: `REQUIRE_OBJECT`는 `control`로 유지되며, `mesh/archetypes.ts`의 분할표가 이를 고정한다. `for-of break`/`continue`를 포함한 동기 코퍼스가 `balanced`/`hardened` literal·packed 양쪽에서 통과한다(`preset-mesh.test.ts`).

---

## 4. 권고 마일스톤 순서 (채택, [SPEC.md §5](../SPEC.md) 반영)

현재 M2.2가 "파티셔닝 + `π_k` + 혼돈"을 한 묶음에 넣어 **가장 큰 두 위험(P2-1, P2-3)을 동시에** 진다. 분리를 권한다.

```text
M2.0  메쉬 배선만: 2노드, 단일 π, 교차 JMP/예외/finally/await 코퍼스   ← P2-1 격리
M2.1  패커 + 크기 게이트 연결 + 프리셋 상한 + PreparedModule 직렬화  ← P2-5/P2-6/P2-7
M2.2  아키타입 분할 + π_k + 경계 브리지 + opcode 완전 분할  ← P2-4/P2-8/P2-10/P2-11
M2.3  Chaos Canopy v1 + 우회 시 오동작 증명                            ← P2-3
M2.4  NodePool (pin 정책 확정 후)                                      ← P2-2
M2.5  env 브리지 + prepareIR/synthesizeFromIR 2단계 API                ← P2-9
```

---

## 5. 이번 라운드에서 다루지 않은 것

- `StackBackend` 편입(`G-2.5`)의 시맨틱 동등성 — 로드맵 단계라 이번 범위 밖.
- 비동기 메쉬 호핑(`INV-T3`)의 마이크로태스크 순서 — Phase 4 계약이며 ADR-0004에서 이미 결정됨.
- `K` 자동 결정식의 구체 수치 — P2-4에서 측정 후 확정으로 미룸.
- 혼돈 수풀의 실제 방어 효과 — THREAT_MODEL §4.1이 이미 한계를 명시했고, 축 ③ 벤치에서 측정할 항목.
