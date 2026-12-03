# ADR-0006: StackBackend 노드 플러그인 경계, 스택 서브 ISA, 그리고 G-2.5 이종 메쉬 게이트

- **상태**: 보류 (Deferred, 2026-12-03) — `D19`~`D23`(스택 서브 ISA 9종·스택 스케줄러·`CallFrame.stack`)는 공수 대비 보안·AI 저항성 편익이 낮아 구현을 보류하고 **Phase 3(`G-3`)로 직행**한다. `D18`의 노드 단위 파이프라인 배선(`compileMeshFunction` → 백엔드/노드 리라이트 훅)만 Phase 3 기반으로 흡수한다.
- **날짜**: 2026-12-03
- **관련 문서**: [SPEC.md](../SPEC.md), [IR.md](../IR.md) §4.8·§4.15·§5, [RUNTIME_CONTRACT.md](../RUNTIME_CONTRACT.md) §2, [BENCH_GATES.md](../BENCH_GATES.md) §3.5, [ADR-0002](./0002-mvp-backend-topology.md), [ADR-0005](./0005-role-archetypes-and-chaos-canopy.md)

---

## 배경

Phase 2.5(`G-2.5`)의 목표는 `data` 아키타입 노드에 `StackBackend`를 플러그인으로 편입해 `VmBackend` 추상화의 건전성을 증명하고, Register/Stack 이종 패러다임 메쉬를 실증하는 것이다. 현재 저장소의 상태는 다음과 같다.

1. `packages/core/src/backends/types.ts`에 `VmBackend`/`NodeAssignment`/`CompiledNodeArtifact`가 선언되어 있지만, 실제 메쉬 컴파일 경로(`compileMeshModule` → `compileMeshFunction`)는 `RegisterBackend`를 호출하지 않고 노드별 `Assembler`를 직접 사용한다. 즉 인터페이스는 **문서상 계약**일 뿐 생산 경로에 배선되지 않았다.
2. `StackBackend` 구현과 스택 ISA는 존재하지 않는다. `RUNTIME_CONTRACT` §2.1의 `CallFrame.stack?`만 예약되어 있다.
3. 엔진 id `0..3`은 아키타입별 **핸들러 부분집합** 선택자이며, 서로 다른 실행 의미를 갖지 않는다. 스택 엔진은 이와 구분되는 새 엔진 id가 필요하다.
4. `fast` literal golden SHA-256, packed `version = 4`, `OPS` 89개/아키타입 94개 분할은 현재 기준선이다. G-2.5는 이 기준선을 깨지 않으면서 `balanced`/`hardened`에만 이종 노드를 추가해야 한다.

이 ADR은 위 공백을 메우기 위해 다음을 확정한다: 노드 백엔드 경계, 스택 서브 ISA, 스택 스케줄러, 런타임 수명주기, 노드 선택·폴백, 직렬화·무결성·게이트.

---

## 결정

### D18. `VmBackend`를 노드 IR 리라이트 경계로 확장한다

`compileMeshFunction`은 노드마다 백엔드를 선택하고, 백엔드가 반환한 **노드 로컬 `FunctionIR`**을 기존 `Assembler`로 조립한다. 기존 `mineSuperoperators`/`compileNode`(자기 직렬화 아티팩트 경로)는 유지하되, 내장 메쉬 경로는 새 메서드를 사용한다.

```ts
export interface NodeRewriteContext {
  readonly fnId: number;
  readonly nodeIndex: number;
  readonly archetype: number;
  readonly variantSeed: number;
  /** 전체 함수 CFG 기준 자연 루프(hot) 블록 id 집합(리라이트 전 원본 id). */
  readonly hotBlocks: ReadonlySet<number>;
  /** 리라이트 전·π 적용 전 논리 슬롯별 총 읽기 횟수 (`countSlotReads(plan.fn)`). */
  readonly slotReads: ReadonlyMap<number, number>;
}
```

```ts
export interface VmBackend {
  readonly paradigm: BackendParadigm;

  /** 이 백엔드가 소유한 노드의 런타임 엔진 id. */
  engineId(archetype: number): number;

  /** false면 해당 노드를 RegisterBackend로 폴백한다. */
  supports(module: ModuleIR, view: MeshNodeView, context: NodeRewriteContext): boolean;

  /** 노드 로컬 IR 리라이트. Register는 `view.fn`을 그대로 반환한다. */
  rewriteNode(module: ModuleIR, view: MeshNodeView, context: NodeRewriteContext): FunctionIR;

  /** 외부 자체 직렬화 백엔드용 기존 아티팩트 경로(내장 메쉬 경로에서는 미사용). */
  mineSuperoperators(assignment: NodeAssignment): SuperopPlan;
  compileNode(
    module: ModuleIR,
    assignment: NodeAssignment,
    superops: SuperopPlan,
    prng: SeededPrng,
  ): CompiledNodeArtifact;
}
```

- `RegisterBackend.engineId(archetype)`는 `archetype`을 그대로 반환하고, `rewriteNode`는 identity다.
- `StackBackend.engineId()`는 항상 `STACK_ENGINE_ID = 4`를 반환한다. `StackBackend.compileNode`는 `rewriteNode` 결과를 공유 어셈블러로 조립해 아티팩트를 만들 수 있으며, 내장 경로는 호출하지 않는다.
- `compileMeshFunction`은 스택 백엔드가 리라이트한 노드를 `emitBlocks`로 넘길 때 레지스터 peephole `superops`를 건너뛴다(`reads: undefined`, 기존 `countSlotReads(fn)`은 리라이트 전 기준이므로 스택 노드에 적용하지 않는다).
- **id 공간·플러밍**: `hotBlocks`는 리라이트 전 **함수 전역 원본 블록 id**이며, `MeshNodeView.localToGlobal`로 노드 로컬 블록을 원본 id로 되돌려 Cold Path 조건을 판정한다. `slotReads`는 π 적용 전 논리 슬롯 id다. 현 `MeshFunctionPlan`은 hot set을 반환하지 않으므로 `planMeshFunction`/`MeshFunctionPlan`에 hot 블록 집합을 추가하거나 `computeLoopDepths` 결과를 `compileMeshModule`에서 `NodeRewriteContext`로 전달한다.
- `CompiledNodeArtifact`는 향후 `WasmBackend` 같은 자기 직렬화 백엔드의 경계로 남긴다. 이번 단계에서 삭제하지 않는다.

### D19. `data` 노드 전용 스택 서브 ISA를 추가한다

스택 노드는 기존 워드 인코딩 안에서 **데이터 연산만 스택 형태**로 실행하고, 나머지 opcode는 레지스터 형태를 유지하는 하이브리드 노드다. 새 opcode는 `OPS` id `89..97`에 추가한다.

| id | name | operands | stack effect | 의미 |
| :---: | :--- | :--- | :--- | :--- |
| 89 | `PUSH` | `R` | `… → …, v` | 슬롯 값을 스택에 push |
| 90 | `PUSHC` | `C` | `… → …, k` | 상수 풀 값을 push |
| 91 | `POP` | `W` | `…, v → …` | 스택 top을 슬롯에 저장 |
| 92 | `GET_PROP_S` | — | `…, obj, key → …, value` | `obj[key]` (pop key, obj) |
| 93 | `SET_PROP_S` | `I` | `…, obj, key, value → …` | `Reflect.set` + strict 즉시값 |
| 94 | `DEL_PROP_S` | `I` | `…, obj, key → …, boolean` | `Reflect.deleteProperty` + strict 즉시값 |
| 95 | `ARR_PUSH_S` | — | `…, arr, value → …` | `arr.push(value)` |
| 96 | `OBJ_SPREAD_S` | — | `…, target, source → …` | 기존 `_cp(target, source)` |
| 97 | `IN_S` | — | `…, obj, key → …, boolean` | `Reflect.has(obj, key)` |

- **분할 영향**: `OPS` 89개 → **98개**, §4.8 서로소 합계 94개 → **103개**, `data` 13개 → **22개**. 나머지 아키타입 수는 변하지 않는다.
- `PUSH`/`POP`은 슬롯 피연산자(`R`/`W`)이므로 `π_k` 치환·`validateProgram`의 슬롯 범위 검사 대상이다. 스택 연산 opcode는 슬롯 피연산자가 없어 `π_k` 영향을 받지 않는다.
- `GET_PROP_S`/`SET_PROP_S`/`DEL_PROP_S`/`IN_S`는 기존 레지스터 핸들러와 **동일한 예외 타입·메시지·`Reflect` 순서**를 사용한다. `SET_PROP_S`/`DEL_PROP_S`의 strict 플래그는 기존처럼 즉시값 `I`로 전달한다. `IN_S`는 IR의 `(key, obj)` 필드 순서와 혼동되지 않도록 **top=`key`, 아래=`obj`**(`const key = st.pop(), obj = st.pop(); st.push(Reflect.has(obj, key))`)로 고정한다.
- `LEN`/`LOAD_IDX`는 lowering이 방출하지 않고 손 조립 커널·참조 VM 전용이므로 스택 형태를 추가하지 않는다. `OBJ_NEW`/`ARR_NEW`/`NEW_REGEXP`/`ARRAY_REST`/`OBJECT_REST`도 레지스터 형태를 유지한다(스택 노드 내 혼합 허용).
- **`IrOp`·어셈블러 계약**: `ir/types.ts`의 `IrOp`에 9종을 추가한다 — `{ op: 'PUSH'; src }`, `{ op: 'PUSHC'; constIdx }`, `{ op: 'POP'; dst }`, `{ op: 'GET_PROP_S' }`, `{ op: 'SET_PROP_S' }`, `{ op: 'DEL_PROP_S' }`, `{ op: 'ARR_PUSH_S' }`, `{ op: 'OBJ_SPREAD_S' }`, `{ op: 'IN_S' }`. `IrOp`는 75 → **84**가 되며, §4.8 총계 103은 새 op가 `OPS` 축에 계상되므로 변하지 않는다. `SET_PROP_S`/`DEL_PROP_S`는 `fn.strict`를 조립 시 즉시값으로 방출한다. `Assembler`에 `push`/`pushConst`/`pop`/`getPropStack`/`setPropStack`/`delPropStack`/`arrPushStack`/`objSpreadStack`/`hasPropStack`을 추가하고, `register.ts`의 `assembleOp`와 참조 `runVm`의 opcode `switch`가 같은 9종을 처리해야 한다. `emitter-parity.test.ts`는 이 9종을 직접 조립한 `FunctionIR` 픽스처로 두 런타임을 비교한다(현재 예외 `LEN`/`LOAD_IDX` 외 추가 예외 금지).
- `fast`는 스택 노드를 생성하지 않으므로 새 opcode가 출력에 등장하지 않는다. literal golden과 packed 바이트는 불변이다.

### D20. 블록 로컬 단일 사용 값 스택 스케줄러와 `PUSHC` 퓨전

`StackBackend`는 노드의 각 기본 블록을 순서대로 순회하며 **블록 로컬 단일 사용 값 캐시**를 유지한다. 스택은 노드 간·블록 간 상태가 아니며, 모든 경계에서 높이 0이다.

- **단일 사용 상주 규칙(다중 사용 파괴 방지)**: 상태 `S`는 스택 bottom→top의 **슬롯 id 배열**이며, **`context.slotReads.get(slot) === 1`이고 같은 블록 내에서만 소비되는 임시 슬롯만** unspilled 상태로 `S`에 남긴다. 결과가 있는 화이트리스트 op(`GET_PROP`, `DEL_PROP`, `IN`)의 `dst`가 `slotReads > 1`이거나 다른 블록·`catch`에서 읽힐 수 있으면(동일 블록 내 단일 소비가 증명되지 않으면) 결과 직후 **`POP dst`로 즉시 슬롯에 물질화**한다.
- **`CONST → PUSHC` 퓨전(비용 모델 통과 핵심)**: 블록 내 `CONST dst, constIdx`가 `slotReads.get(dst) === 1`이고 같은 블록의 후속 화이트리스트 데이터 op 피연산자로만 소비되면(중간에 `dst` 재정의·예외 전 읽기 없음), 3워드 `CONST` 방출을 보류하고 소비 지점에 **2워드 `PUSHC constIdx`**를 직접 방출한다. 보류된 상수가 비화이트리스트 op·블록 종료·중복 사용을 만나면 그 직전에 원래 `CONST`로 물질화한다.
- **다중 피연산자 push 규칙(역순 파괴·중복 피연산자 방지)**: 2~3항 화이트리스트 op의 피연산자 튜플 `[op_0, …, op_{k-1}]`(bottom→top)을 준비할 때:
  1. 튜플 중 어느 피연산자라도 `S`의 top 아래에 매몰되어 있거나, **같은 슬롯이 튜플 안에 중복 등장**(`obj[obj]`, `a[a] = a`, `arr.push(arr)`)하면서 `S`에 들어 있으면, push를 시작하기 전에 해당 슬롯까지 역순 `POP`으로 먼저 슬롯에 내린다.
  2. 첫 피연산자 `op_0`가 `S`의 top이고 뒤 피연산자(`op_1..`)와 중복되지 않으면 in-place 소비한다(`S.pop()`, 0워드). 그 외 모든 피연산자는 순서대로 보류 상수면 `PUSHC`, 아니면 `PUSH slot`으로 올린다.
  3. 이렇게 하면 뒤 피연산자를 올리다가 앞서 올린 피연산자를 `POP`하거나 중복 피연산자를 1회만 올려 언더플로하는 경로가 원천 차단된다.
- **비화이트리스트 op 경계**: 비화이트리스트(레지스터 형태) op를 방출하기 전에 `S`에 남은 unspilled 항목을 역순 `POP`으로 높이 0까지 비우고 보류 상수가 해당 op에 읽히면 `CONST`로 물질화한다(`CALL`·예외·사이드이펙트 경계 단순화).
- **블록 종료 규칙**: terminator(`JMP`, `JMP_IF_FALSE`, `RET`, `THROW`, `AWAIT`, `MESH_JUMP`, `CHAOS_JUMP`, `END_FINALLY`)를 방출하기 전에 `S`를 역순으로 `POP`해 높이 0으로 만들고 보류 상수를 물질화한다. 따라서 교차 노드 전이·핸들러 진입·`await` 재개 시 스택 상태를 전달하지 않는다.
- **결정성**: 보류 상수·`S`·`POP` 순서는 IR 명령 순서로 결정된다. 동일 `(IR, seed)`는 동일 바이트를 낸다.
- **안전 상한**: 블록 내 최대 깊이가 `MAX_STACK_DEPTH = 64`를 넘으면 폴백한다.
- **비용 모델**: 스택 형태의 예상 워드 수가 레지스터 형태보다 **작지 않으면**(`stackWords >= regWords`) 해당 노드는 레지스터로 폴백한다. `CONST → PUSHC` 퓨전과 단일 사용 temp 연쇄(`POP` 생략)로 `obj.a.b`(14w→10w), `{ a: 1, b: 2, c: 3 }`(35w→26w), `[1, 2, 3]`(6w→5w/원소) 등에서 노드 단위 크기 비회귀를 보장한다.

### D21. 런타임 스택 수명주기와 경계 리셋

- `CallFrame.stack`은 스택 노드의 첫 스택 op에서 `[]`로 지연 생성한다(`const st = f.st || (f.st = [])`). 레지스터 노드 프레임에는 할당하지 않는다.
- 스택은 **노드 로컬 스크래치**다. `MESH_JUMP`/`CHAOS_JUMP`/교차 `catch`/`RET`/`THROW`/`AWAIT`에서 다음 노드로 전달하지 않는다.
- 예외는 표현식 중간(예: `PUSH obj; PUSH key; GET_PROP_S`)에서 발생할 수 있다. 따라서 `catch` 진입 시 `f.st.length = 0`으로 리셋한 뒤 핸들러로 이동한다. `emitNodeTransition`도 `hasStack`일 때 동일하게 리셋한다.
- `AWAIT`는 스택 높이 0에서만 발생하도록 스케줄러가 보장하며, 정지·재개 프레임에 스택 값을 저장하지 않는다. `await`가 포함된 함수/노드는 스택 후보에서 제외한다.
- 런타임은 신뢰된 빌드 산출물을 전제로 underflow/overflow를 검사하지 않는다. 대신 `StackBackend`가 정적 높이 검증을 통과한 노드만 방출하고, 실패 시 레지스터로 폴백한다. 잘못된 packed 입력 방어는 기존 threat model 범위를 따른다.
- `NodePool`/에폭 Wipe는 코드·LUT만 대상으로 하며, 스택은 JS 값 배열이므로 pin/wip 대상이 아니다.

### D22. 선택·폴백은 결정적이며 `hardened`에서 먼저 활성화한다

- 내부 옵션 `MeshCompileOptions.stack?: boolean`을 추가한다. 프리셋 유도는 **`hardened`만 `stack: true`**, `balanced`/`fast`는 `false`다. `balanced`는 5~10KB 크기·속도 게이트가 더 빡빡하므로, G-2.5 실측 후 별도로 켠다.
- 후보 조건: `nodeArchetypes[i] === data`, 함수가 `isAsync`가 아님, 노드에 `AWAIT`가 없음, **노드의 모든 블록이 자연 루프(hot set) 밖**(G-2.5는 Cold Path만), 화이트리스트 op를 1개 이상 사용, 스케줄러·높이 검증 성공, 비용 모델 통과. 핫 데이터 루프의 스택화는 G-3 이후로 미룬다.
- 하나라도 실패하면 `RegisterBackend`로 폴백하고 `stackFallbackReason`을 진단용으로 기록한다(직렬화하지 않음). 폴백은 시드와 무관하게 동일하다.
- `nodeArchetypes`는 파티셔너의 `data` 분류를 그대로 유지한다. `VmNodeCode.engine = 4`가 스택 노드를 표시하며, `archetypeName(4)`는 호출하지 않는다. `engine` id `0..3`의 의미는 변하지 않는다.
- G-2.5 이종성 지표: 픽스처에 엔진 `4` 노드와 레지스터 엔진(`0..3`) 노드가 **동시에** 존재하고, 스택 노드가 최소 1개의 스택 opcode를 사용하며, 두 엔진의 핸들러 집합이 동일하지 않아야 한다.

### D23. 출력·직렬화·무결성 불변식

- `fast`는 `stack: false`이므로 literal golden 3종과 packed 바이트가 불변이다.
- `hasStack` 기능 플래그를 추가한다. **판정은 `program`의 사용 opcode에 스택 opcode가 있거나 어느 노드/함수의 `engine === 4`인 경우**로 한다(`detectRuntimeFeatures(program, used)`에서 계산). `_mf`의 `stack` 필드, `_st` 지연 생성 헬퍼, catch/전이 리셋, 엔진 4 팔은 `hasStack`일 때만 방출한다. 또한 `OBJ_SPREAD_S`가 `_cp`를 호출하므로 `features.ts`의 `needsSpread`는 `Op.OBJ_SPREAD`와 `Op.OBJ_SPREAD_S`를 함께 검사한다. 스택을 쓰지 않는 번들은 바이트가 변하지 않는다.
- `collectEngineCases`는 엔진 4에 대해 **스택 팔 + 해당 노드가 실제 사용하는 레지스터 팔**을 합친다. 통합 엔진(`buildOpcodeCases`)도 `used`로 트리셰이킹되므로 `used`에 스택 opcode가 포함된 경우에만 해당 팔을 방출한다(`fast`/`balanced`는 `used`에 스택 opcode가 없어 0바이트 불변이며, `emitter-parity.test.ts`가 단일 노드 픽스처로 `OPS` `89..97` 전건을 검증할 수 있다).
- 와이어 포맷은 `version = 4`를 유지한다. 새 opcode는 추가 id일 뿐 필드 레이아웃을 바꾸지 않는다. `engine`은 기존 varint 필드로 `4`를 기록한다.
- `π_k`는 `PUSH`/`POP`의 슬롯 피연산자에 적용한다. `slotRemapStatement`는 슬롯만 리맵하며 스택은 이미 비어 있다.
- `INV-C1` 다이제스트는 기존 `H(engine, code, π, prev)`를 그대로 사용한다. 엔진 id `4`가 입력에 포함되므로 스택 노드의 digest는 레지스터 노드와 구별된다.
- `NodePool` 실링/스폰은 코드 워드 전체를 대상으로 하므로 새 opcode도 자동으로 보호된다.

---

## 결과

### 긍정적 영향

- `VmBackend`가 문서상 인터페이스에서 **생산 경로의 실제 플러그인 경계**로 승격된다.
- `data` 노드의 프로퍼티 접근이 `GET_PROP` 4워드 → `PUSH`/`PUSH`/`GET_PROP_S`/`POP` 형태로 바뀌며, 값이 연속 사용되면 중간 `POP`이 제거되어 노드 크기가 줄 수 있다.
- 스택 높이 0 경계·catch 리셋·await 제외로 기존 메쉬 전이·비동기·핸들러 계약을 건드리지 않는다.
- `fast`와 `balanced`는 기본적으로 바이트·동작이 변하지 않아 기존 golden/게이트를 유지한다.

### 비용·위험

- 새 opcode 9개로 `OPS`·§4.8 분할·커버리지 테스트·문서 수치가 갱신된다.
- 스택 스케줄러의 정적 높이 증명과 비용 모델이 잘못되면 폴백률이 높아져 이종성이 사라질 수 있다. G-2.5 게이트에서 엔진 4 노드 존재를 단정한다.
- `StackBackend`는 `hardened`에만 기본 활성화되므로, `balanced` 적용은 별도 실측 후 결정한다.

### 대안과 기각 이유

1. **전체 노드를 순수 스택 머신으로 재컴파일**: 제어 흐름·호출·예외·`await`까지 스택 형태로 바꾸면 구현·검증 범위가 G-2.5를 크게 넘고 크기 회귀 위험이 높다. 데이터 연산만 스택화하는 하이브리드로 범위를 제한한다.
2. **기존 opcode를 엔진 4에서 스택 의미로 재해석**: 단일 `OPS` 피연산자 표·검증기·`π_k`가 깨진다. 새 opcode id로 분리한다.
3. **`CompiledNodeArtifact`만 사용해 전체 메쉬 경로를 재작성**: `consts`/`handlers`/교차 노드 라벨 패치가 아티팩트에 없어 현 런타임 모델과 맞지 않는다. 노드 IR 리라이트 경계를 추가하고 아티팩트 경로는 future backend용으로 남긴다.
4. **`balanced`에도 즉시 활성화**: M2.5에서 확정한 `balanced` 크기·속도 상한과 충돌할 수 있다. `hardened` 선행 후 실측으로 확장한다.

---

## 검증 계획 (`G-2.5`)

1. **시맨틱**: 기존 차등 코퍼스(`preset-mesh`, `emitter-parity`, `mesh-runtime`)를 `hardened + stack`으로 재실행해 100% 동일 결과를 확인한다. `env` 브릿지·`for (let)`·예외·`finally`·클로저 포함.
2. **이종성**: 데이터 노드와 compute/control 노드가 함께 있는 픽스처에서 엔진 4와 레지스터 엔진이 동시에 존재하고, 스택 노드가 화이트리스트 op를 실제 사용하는지 단정한다.
3. **스택 불변식**: 블록 경계 높이 0, terminator 앞 flush, catch/전이 리셋, `await` 노드 제외, 깊이 상한, 폴백 사유를 단위 테스트로 고정한다.
4. **런타임**: 표현식 중간 예외 후 스택 리셋, 교차 `MESH_JUMP`/`CHAOS_JUMP`, `π_k`가 `PUSH`/`POP`에 적용, sealed/packed/NodePool 왕복, `INV-C1` 통과.
5. **크기·속도**: `hardened` min+gzip ≤ 20KB, `balanced`/`fast` 불변, `fast` literal golden 불변, `bench:preset` 보고. 노드 단위 비용 모델로 크기 비회귀를 보장하고, 속도는 G-2.5 실측으로 상한을 확정한다.
6. **문서**: `OPS` 98·분할 103 수치, ADR-0006, IR §4.15, RUNTIME_CONTRACT §2.6, BENCH_GATES §3.5를 구현 커밋에서 함께 갱신한다.
