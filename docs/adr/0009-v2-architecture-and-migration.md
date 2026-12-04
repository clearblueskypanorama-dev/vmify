# ADR-0009: v2 아키텍처 — Canonical IR 오라클, 이종 ISA 플러그인, 위생적 JsAst, 개방형 FeaturePlugin

- **상태**: 채택 (Accepted, 설계 확정 2026-12-04 — `V2-0`~`V2-6`·`V2-7` 완료)
- **날짜**: 2026-12-04
- **관련 문서**: [v2 리팩터링 handoff](../vmify_v2_architecture_refactoring_handoff.md), [SPEC.md](../SPEC.md), [IR.md](../IR.md), [RUNTIME_CONTRACT.md](../RUNTIME_CONTRACT.md), [BENCH_GATES.md](../BENCH_GATES.md), [ADR-0001](./0001-node-cache-key-invariant.md), [ADR-0004](./0004-sync-fiber-default-preset.md), [ADR-0005](./0005-role-archetypes-and-chaos-canopy.md), [ADR-0007](./0007-phase3-polymorphic-mesh-and-chaos-v2.md), [ADR-0008](./0008-phase4-async-fiber-and-opt-in-hardening.md)

---

## 배경

`M4.6`/`G-4` 종결 시점의 코드베이스는 기능적으로 완성됐지만, 기능 하나가 `isa/`, `backends/`, `mesh/`, `pack/`, `runtime/`, `runtime/emit/`에 걸쳐 대칭 중복되고, 문자열 템플릿과 수동 피처 플래그가 결합되어 있다. 이 구조는 다음을 어렵게 만든다.

1. 새 프리셋·난독화 패스를 추가할 때 4~6개 디렉터리를 동시에 수정해야 한다.
2. 카오스 경계 납치가 어셈블 이후 2-Pass 재어셈블과 인덱스 수동 보정을 요구한다.
3. 인메모리 VM과 방출 런타임이 오피코드 시맨틱·디코더·다이제스트를 각각 중복 구현한다.
4. 문자열 템플릿은 식별자 충돌·연산자 우선순위·상수 접근 경로 누락을 컴파일 타임에 잡지 못한다.

v2는 위 문제를 구조적으로 제거하고, 이종 ISA 백엔드와 외부 커스텀 패스를 1급으로 여는 것을 목표로 한다.

---

## 결정

### D39. 인메모리 VM은 Canonical IR 오라클로 축소한다 (AD-1)

- `runtime/vm.ts`의 물리 오피코드 역변환, 슬롯 실링, 카오스, 파이버, per-call LUT를 v2 실행 경로에서 제거한다.
- v2의 인메모리 실행기는 `ir/oracle.ts` 하나이며, `Canonical ModuleIR`만 직접 해석한다. 목적은 프로덕션 실행이 아니라 **프론트엔드·lowering·그래프 변환의 디버깅/검증 오라클**이다.
- `runVm`은 레거시 경로로 `V2-6`까지 유지한다. v2 오라클은 별도 진입점으로 추가하고, `lower`/`scope-oracle`/`async`/`differential` 코퍼스를 양쪽에 물려 의미 동등성을 확인한다.
- 오라클은 부수효과·예외·`await` 순서를 네이티브와 동일하게 유지하되, 난독화·성능 최적화는 담당하지 않는다.

### D40. 노드 외부 ABI와 노드 내부 ISA를 분리한다 (AD-2)

- **`FrameAbi`**: `slots`, `cells`, `env`, `this`, 반환/예외/`await` 계약, 프레임 수명주기. 아키텍처와 무관하다.
- **`VmArchitecturePlugin`**: `archId`, `supports(node, fn)`, `compileNode`, `validateNode`, `serializePayload`, `emitPayloadReader`, `emitDispatcher`. 노드 내부 실행 모델만 담당한다.
- `RegionNode`는 `archId`를, `MeshEdge`는 라우팅과 `hijackedOps`를 어셈블 이전에 확정한다. 기본 구현은 `arch/register/` 하나이며, `StackArch`/`SubleqArch`는 같은 계약으로 추가한다.
- 하나의 함수/번들 안에서 리전별로 서로 다른 `archId`를 허용한다. 초기 마일스톤은 함수당 단일 아키텍처이고, `V2-7` 파일럿에서 리전 혼용을 실증한다.
- `PreparedModule`은 v3, wire는 `archId` 태그를 포함하는 새 포맷으로 정의한다. 구 wire v5와의 바이트 호환은 요구하지 않는다(AD-5).

### D41. 런타임 코드 생성은 위생적 `JsAst`로 통일한다 (AD-3)

- `runtime/emit/*`의 문자열 템플릿 연결을 폐기하고, `JsExpr`/`JsStmt` 태그드 유니온 + `SymId` 심볼 아레나 + 우선순위 기반 프린터로 대체한다.
- `RuntimeBuildContext`는 `freshSym`, `captureIntrinsic`, `useHelper`(도달성 기반 위상 정렬), `subSeed`를 제공한다.
- **모든 상수 접근은 `readConst(frame, index)`, 모든 Int32 이항 연산은 `emitInt32Binary(op, lhs, rhs)`를 통과한다.** 일반 핸들러, 병합 핸들러, 슈퍼오퍼, MBA 인터셉터가 같은 인터셉터를 공유하므로 per-call LUT·MBA 누락이 구조적으로 불가능하다. 이 규칙은 `V2-0`에서 발견된 병합 핸들러 상수 파손을 재발 방지한다.
- 심볼·헬퍼·케이스 방출 순서는 키 정렬 또는 삽입 순서 배열로 고정해 TS/Rust 양쪽에서 시드 동일 바이트를 보장한다.

### D42. 파이프라인은 수직 `FeaturePlugin`과 선언적 프리셋 레시피로 연다 (AD-4)

- 모든 난독화·하드닝 기능은 `FeaturePlugin`으로 캡슐화한다: `validateOptions`, `transformGraph`, `transformArtifact`, `createRuntimeHooks`, `requires`, `runAfter`.
- 런타임 훅은 단일 프레임 정리 문장만 반환한다. **프레임 배열(`fs`)을 파괴적으로 비우는 코드는 코어 `FrameLifecycle`만 생성한다.** 이 규칙은 `_re`/`_xr` 이중 pop 누수를 재발 방지한다.
- `fast`/`balanced`/`hardened`는 내장 플러그인 조합 레시피로 재정의하고, `createPolymorphicPreset(seed)`가 파라미터·엔진 풀·아키텍처 조합을 결정론적으로 변주한다.
- 외부 패키지는 공개 `FeaturePlugin` API로 커스텀 패스를 주입할 수 있다. 프리셋 레시피는 플러그인 ID와 옵션만으로 표현한다.

### D43. 하위 호환은 폐기하되, 마이그레이션은 가산적으로 수행한다 (AD-5)

- **폐기**: wire v5 바이트 호환, `PreparedModule` v2 스키마, 레거시 내부 인터페이스, `fast` literal golden SHA-256의 "불변" 지위.
- **유지**: `@vmify/core` 공개 함수(`obfuscate`, `prepareIR`, `synthesizeFromIR`), 프리셋 이름(`fast`/`balanced`/`hardened`), `isa`/`mesh`/`runtime` namespace export, `fast` 크기 예산과 결정론 해시.
- **마이그레이션 방식**: 신규 모듈(`ir/spec.ts`, `ir/oracle.ts`, `js-ast/`, `graph/`, `codec/`, `pipeline/`, `arch/`, `features/`)을 **추가**하고 레거시는 `V2-6`까지 유지한다. 내부 `pipelineVersion: 'legacy' | 'v2'` 스위치로 같은 코퍼스를 양쪽에 물린다.
- 판정 기준은 바이트 동일성이 아니라 **의미 차분**(출력·예외·`await`/`finally` 순서·체크섬)이다. 바이트 결정론은 별도 리포트 해시로 확인한다.
- 레거시 삭제는 `V2-6`에서 일괄 수행한다. 기능별 조기 삭제는 차분 기준선을 잃으므로 금지한다.

### D44. 안전망을 먼저 세운다 (`V2-0`)

v2 착수 전에 현재 코드의 실제 결함 2건을 재현 테스트로 고정하고 수정한다.

- **병합 핸들러 상수 파손**: `runtime/emit/merge.ts`의 `W,C` 병합 팔이 `perCall`을 받지 않아 `k[_a]`를 평문으로 방출한다. `hardened`(`mergedHandlers: true`) + `perCallDecode: true` 조합에서 `CONST`/`LOAD_GLOBAL`/`TYPEOF_GLOBAL`이 병합되면 마스킹 객체가 값으로 새어 나온다. 수정은 `perCall`을 `formatMergedArm`까지 전달하고 `_ck(f, _a)`를 쓰는 것이다.
- **프레임 정리 이중 pop**: `_re`(NodePool)와 `_xr`(PerCall)가 둘 다 `fs.pop()`으로 배열을 비운다. `_re`가 먼저 실행되면 `_xr`은 아무것도 하지 않아 epoch `refCount`/LUT가 누수되고, 일부 경로는 `_xr` 호출 자체가 없다. 수정은 프레임당 `_xl(f)` → `_nr(f.fid, f.nd)`를 수행하는 단일 `_rel(fs)`로 통일하고, `perCall`만 켜진 비실링 경로에도 `try/catch`를 추가하는 것이다.
- 두 수정은 와이어·프리셋 시맨틱을 바꾸지 않는다. 회귀 테스트는 `packages/core/test/v2-hotfix.test.ts`가 소유하며, `V2-5`에서 v2 파이프라인에도 같은 테스트를 통과시킨다.

### D45. `V2-5`는 기능 경계로 네 단계 나눈다

`hardened` 개통은 서로 다른 위험을 한 커밋에 섞지 않도록 네 단계로 나눈다.

- **`V2-5a` handler shape**: MBA·merged handler·Lv.2 synthesis. 바이트코드 수명주기나 노드 전환을 건드리지 않는 순수 방출 형태 변경이다.
- **`V2-5b` boundary entanglement**: cold-block 후행 `Int32` op를 engine 4 `prog`로 옮기는 2-pass. 컴파일 입력이 바뀌므로 파이프라인 재컴파일 경계를 먼저 고정한다.
- **`V2-5c` runtime lifecycle**: per-call LUT·async hop·fiber slice. 프레임 필드, 노드 pin, 정리 경로가 함께 움직인다.
- **`V2-5d` cutover**: `hardened` 레시피와 profile 게이트, `INV-T1~T4`, G-3·`V2-0` 회귀.

`V2-5a`~`c`는 내부 옵션과 테스트로만 검증하고, 공개 `hardened` 경로는 `V2-5d`까지 v1을 유지한다. `fast`/`balanced`는 새 옵션의 기본값이 꺼져 있어 출력이 변하지 않는다.

entanglement는 IR 수준의 op 제외 → 재컴파일 → artifact 재계획 순서를 쓴다. artifact 단계에서 바이트코드를 직접 제거하면 분기·핸들러 오프셋 보정이 필요하고 ISA 변경 없이는 안전하지 않기 때문이다.

### D46. `V2-6`은 레거시 삭제와 실행 기준 전환을 세 단계로 나눈다

`V2-6`은 v1 컴파일러·이미터·해석기를 한 번에 지우지 않고, 실행 기준을 먼저 옮긴다.

- **`V2-6a` v2 단일 빌드**: `fast` packed까지 `FAST_RECIPE`로 보내고 `PIPELINE_VERSION` 롤백 스위치를 제거한다. v2 이미터가 쓰는 support emitter는 `runtime/emit/`에서 `runtime/codegen/`으로 옮겨 v1 전용 모듈과 분리한다. `fast` packed는 v1 바이트 golden을 폐기하고 v2 결정론 SHA-256과 크기 예산으로 재고정한다.
- **`V2-6b` bench/export 전환**: bench는 `runRegisterPipeline`과 emitted v2 런타임으로 옮긴다. `instructions`/`nsPerOp`는 v2 이미터의 opt-in `counters`로 유지하고, fiber는 `fiberStats().slices`, async hop은 `hopStats()`로 계측한다. `tsc -b`가 bench를 함께 빌드하므로 삭제보다 먼저 수행해 트리를 green으로 유지한다.
- **`V2-6c` v1 삭제**: `backends/*`, `runtime/emit.ts`와 v1 전용 `runtime/emit/{cases,frame,prelude,serialize,superops,transition}.ts`, `runtime/vm.ts`·`runtime/fiber.ts`·`runtime/handlers.ts`를 삭제한다. `runVm`은 v2 `VmProgram`의 참조 실행기 역할까지 겸했으므로, 테스트 기준을 native JS·`runOracle`·emitted v2 런타임으로 나눈다. v1 전용 테스트는 삭제하고, 의미 테스트는 oracle/emitted로 옮긴다. `SeededPrng`와 `VmFunction`/`VmProgram` 타입은 삭제 모듈에서 `mutation/prng.ts`·`runtime/types.ts`로 이동한다.

`runVm` 삭제는 D39의 “v2 인메모리 실행기는 `ir/oracle.ts` 하나”를 완성한다. `fast` packed의 v1 바이트 보존은 D43의 “바이트 동일성이 아니라 의미 차분” 원칙에 따라 폐기한다.

### D47. `V2-7`은 Phase F 전 v2 마감 정리이고, Phase F는 `V2-8`로 옮긴다

`V2-6c`로 v1은 사라졌지만 handoff의 세부 목표 네 가지가 남았다. Phase F(동적 프리셋·이종 ISA 실증) 전에 v2 표면을 먼저 닫는다.

- **`V2-7a` capability와 dead IR**: 경계 납치 판정은 마지막 홉 엔진의 `capabilities.supportsEntanglement`만 본다. `engine === 4` 하드코딩을 제거해 신규 카오스 엔진이 경계 납치에 자동 참여하게 한다. `INSTANCEOF`/`GET_KEYS`/`NEW_TARGET`은 lowering이 방출하지 않고 ISA opcode도 없으므로 `IrOp`·`IR_OPS`·oracle·emitter에서 제거한다. `VOID`는 IR 전용으로 남긴다.
- **`V2-7b` 공유 헬퍼**: §5.4의 FNV-1a/XOR/Base64/문자열/카오스 해시를 `codec/runtime-helpers.ts`의 단일 빌더로 모은다. FNV-1a는 `_mx` 하나를 번들당 1회 방출해 `integrity`·`nodePool`·`perCall`이 공유하고, 카오스 arm의 해시는 핫 루프 안에서 식으로 인라인한다. `fast` packed/literal은 이 경로를 쓰지 않아 기존 golden이 유지되고, `balanced`/`hardened`는 크기가 줄어 G-4 리포트를 재고정한다.
- **`V2-7c` 수직 플러그인**: `runtime/codegen/*`을 `features/<name>/`의 `FeaturePlugin`으로 옮기고 `runtime/features.ts` 수동 플래그를 HelperGraph로 대체한다. emitter 재구성이라 `c-1`(features 레이아웃·`emitRuntimeSupport`·기존 플러그인 이동) → `c-2`(support emitter JsAst 전환) → `c-3`(flags/stub 정리) 순으로 나눈다.

**Phase F는 `V2-8`로 옮긴다.** `V2-7`은 Phase F 전 정리 묶음이고, 그 첫 슬라이스가 `V2-7a`다.

---

## 계약 유지·폐기 요약

| 계약 | v2 상태 | 비고 |
| :--- | :--- | :--- |
| `obfuscate`/`prepareIR`/`synthesizeFromIR` 시그니처 | 유지 | 공개 진입점 |
| 프리셋 이름·`ObfuscateOptions` 의미 | 유지 | 내부 배선은 레시피로 재정의 |
| `metadata.profile` | 유지 | v2 프로필 필드 추가 가능 |
| `isa`/`mesh`/`runtime` namespace export | 유지 | bench·cli 호환 |
| wire v5 바이트 | 폐기 | v2 wire는 `archId` 포함 |
| `PreparedModule` v2 JSON | 폐기 | v3로 대체 |
| `fast` literal golden SHA | 폐기(예산·결정론 해시로 대체) | 크기 캡은 유지 |
| `fast` packed golden SHA | `V2-6a`에서 v2 기준으로 재고정 | 결정론 SHA-256·크기 캡 유지 |
| 죽은 IR `INSTANCEOF`/`GET_KEYS`/`NEW_TARGET` | `V2-7a`에서 제거 | lowering 미방출·ISA opcode 없음 |
| 내부 `runtime/emit/*`, `backends/pipeline.ts` | `V2-6`에서 삭제 | v2 support emitter는 `runtime/codegen/`으로 이동 |

---

## 마일스톤

| ID | 대응 | 핵심 산출물 | 완료 조건 |
| :--- | :--- | :--- | :--- |
| `V2-0` | Phase A | 본 ADR, `v2-hotfix.test.ts`, 병합/per-call 정리 수정 | 두 재현 테스트 green, `percall`/`pool`/`tamper` 무회귀 |
| `V2-1` | Phase B | `ir/spec.ts`, `ir/oracle.ts`, `js-ast/*` | spec 전 항목 충족, oracle 차분 100%, printer 재파싱 무오류 (`V2-1` 구현 완료) |
| `V2-2` | Phase C | 단일 `ModuleIR` selective, `graph/partition` | selective 패리티, `dynamicSuperops` ON, 불필요 팩토리 제거 (`V2-2` 구현 완료) |
| `V2-3a` | Phase D1 | `pipeline/*`, `arch/register/{spec,peephole,compiler,validator,emit}` | pipeline/수명주기 단일 정본, 단일 `MatchedSpan[]` 매처, register 컴파일러 차분 (`V2-3a` 구현 완료) |
| `V2-3b-1` | Phase D2 | `arch/register/emitter`, `codec/runtime-helpers`, `legacy-arms` | 단일 노드 JsAst 런타임, 31개 차분 픽스처, CSP·결정론 (`V2-3b-1` 구현 완료) |
| `V2-3b-2` | Phase D3 | `pipeline/presets`, `fast` 개통, `envBridge`, 프렐류드 tree-shaking | `fast` literal end-to-end 차분·크기 예산·결정론 통과 (`V2-3b-2` 구현 완료) |
| `V2-4a` | Phase E0 | `arch/register/arms`, `pipeline/register`, 런타임 훅, 동적 슈퍼오퍼 | 네이티브 arm 차분, 훅 카운터, superop 차분, `legacy-arms` 삭제 (`V2-4a` 구현 완료) |
| `V2-4b` | Phase E1 | mesh 디스패처, slot permutation(`π_k`) | `nodeCount` 2~3 차분·예외·`finally` 순서 일치 (`V2-4b` 구현 완료) |
| `V2-4c` | Phase E2~E3 | ISA permutation, key blinding, v2 packed codec | literal/packed × 시드 차분, key-blinding 벡터, 결정론 해시 (`V2-4c` 구현 완료) |
| `V2-4d-1` | Phase E4 | chaos canopy artifact plugin, `CHAOS_JUMP`, `_ch` | hop 차분·강제 엔진 패리티·결정론 (`V2-4d-1` 구현 완료) |
| `V2-4d-2` | Phase E5 | integrity/seal, node pool | tamper 3단계, pool 통계, `V2-0` 회귀 (`V2-4d-2` 구현 완료) |
| `V2-4d-3` | Phase E5 | `balanced` 공개 컷오버 | `balanced` literal/packed 차분 + G-3 지표 무회귀 (`V2-4d-3` 구현 완료) |
| `V2-5` | Phase E6~E7 | fiber/async-hop/per-call/mba/synthesis | `hardened` 차분 + `INV-T1~T4` + `V2-0` 회귀 green (`V2-5` 완료) |
| `V2-5a` | Phase E6a | handler MBA, merged handlers, Lv.2 synthesis | v2 방출 차분, `-0`/`NaN`/BigInt/any 패리티, CSP off/on |
| `V2-5b` | Phase E6b | boundary entanglement 2-pass, hardened chaos 차분 | engine 2/4·3-hop·hijack 패리티, 실패 시 plain mesh 롤백 (`V2-5b` 구현 완료) |
| `V2-5c` | Phase E7a | per-call LUT, async hop, fiber slice | LUT 수명·pin 균형·슬라이스 회계, `INV-T1~T4` v2 프리뷰 (`V2-5c` 구현 완료) |
| `V2-5d` | Phase E7b | `hardened` 공개 컷오버 | recipe·profile 게이트, `INV-T1~T4`, G-3, `V2-0` (`V2-5d` 구현 완료) |
| `V2-6` | Phase E8 | 레거시 삭제, export/bench/cli 전환 | `V2-6a`~`c` 완료, bench·`bench:m4` 재통과 |
| `V2-6a` | Phase E8a | `fast` packed v2, support emitter 이동 | packed 결정론·크기 예산, 단일 recipe (`V2-6a` 구현 완료) |
| `V2-6b` | Phase E8b | bench/export 전환, opt-in counters | emitted v2 하네스, `bench:m4` 재통과 (`V2-6b` 구현 완료) |
| `V2-6c` | Phase E8c | v1 compiler/emitter/VM 삭제, test reference 전환 | v1 import 0, oracle/emitted 배치 green (`V2-6c` 구현 완료) |
| `V2-7` | Phase E9 | v2 마감 정리 | `V2-7a`~`c` 완료, `V2-8` 대기 |
| `V2-7a` | Phase E9a | capability 기반 entanglement, dead IR 제거 | engine 하드코딩 0, IR 91-way (`V2-7a` 구현 완료) |
| `V2-7b` | Phase E9b | 공유 마이크로 헬퍼, FNV-1a 1회 방출 | fast golden 불변, balanced/hardened 크기 감소 (`V2-7b` 구현 완료) |
| `V2-7c` | Phase E9c | 수직 플러그인, 문자열 템플릿 제거 | `V2-7c-1`~`c-3`, chaos arm raw 예외 (`V2-7c` 완료) |
| `V2-7c-1` | Phase E9c-1 | `features/` 레이아웃, `emitRuntimeSupport` | 동작 불변, 배치 green (`V2-7c-1` 구현 완료) |
| `V2-7c-2a` | Phase E9c-2a | fiber support JsAst 전환 | helper map/tree-shaking, `fiber.ts` 삭제 (`V2-7c-2a` 구현 완료) |
| `V2-7c-2b-1` | Phase E9c-2b-1 | runtime synthesis JsAst 전환 | synthesized/fallback-static 패리티 (`V2-7c-2b-1` 구현 완료) |
| `V2-7c-2b-2` | Phase E9c-2b-2 | literal key-blinding JsAst 전환, pre-table helper | `_bs` pre-table, WTF-8 순서 수정 (`V2-7c-2b-2` 구현 완료) |
| `V2-7c-2b-3` | Phase E9c-2b-3 | per-call LUT JsAst 전환 | 지표 동일, release 경로 정리 (`V2-7c-2b-3` 구현 완료) |
| `V2-7c-2b-4` | Phase E9c-2b-4 | node pool JsAst 전환 | `_na`/`_nr`/`_ne` helper map (`V2-7c-2b-4` 구현 완료) |
| `V2-7c-2b-5` | Phase E9c-2b-5 | integrity verifier JsAst 전환 | `_V`/`_vf` helper map, raw `_P` alias 제거 (`V2-7c-2b-5` 구현 완료) |
| `V2-7c-2b-6` | Phase E9c-2b-6 | chaos support 플러그인 소유 | `emitRawRuntimeSupport`, arm은 raw 유지 (`V2-7c-2b-6` 구현 완료) |
| `V2-7c-3a` | Phase E9c-3a | selective stub emitter JsAst 이동 | named fn/rest/reserve 지원 (`V2-7c-3a` 구현 완료) |
| `V2-7c-3b` | Phase E9c-3b | `runtime/features.ts` → `ProgramFeatures` | 파생 뷰로 통합, 파일 삭제 (`V2-7c-3b` 구현 완료) |
| `V2-7c-4` | Phase E9c-4 | fast golden·G-4 기준선 확정 | fast 불변, balanced/hardened 확정 (`V2-7c-4` 구현 완료) |
| `V2-8` | Phase F | 동적 프리셋, 두 번째 아키텍처 파일럿 | 이종 ISA 리전 혼용 패리티 |

각 마일스톤은 문서 커밋 → 코드·테스트 커밋 순서를 따른다. `balanced` 기본값이 `packed`이므로 packed 이관은 `V2-4c`, 공개 컷오버는 `V2-4d`에서 한 번만 수행한다.

---

## 검증 원칙

- 전체 스위트를 한 번에 실행하지 않는다. 변경과 직접 영향받는 스위트만 파일 배치로 실행한다(OOM 회피).
- v2 각 단계는 `pipelineVersion: 'legacy' | 'v2'` 차분으로 판정한다. 출력·예외 타입/메시지·`finally`/`await` 순서·체크섬이 같아야 한다.
- 결정론 지표는 시드 1 기준 리포트로 고정하고, 벽시계 값은 문서에 고정하지 않는다(`G-3`/`G-4` `A안`).
- `fast`는 크기 예산과 결정론 해시를 유지한다. 그 외 프리셋은 G-3/G-4의 크기·저항성 지표를 회귀 상한으로 재사용한다.

---

## 결과

- v1은 `V2-6`까지 실행 가능한 기준선으로 남고, v2는 그 위에 가산적으로 구축된다.
- `V2-0`의 두 수정으로 현재 제품의 opt-in 조합 결함이 먼저 제거된다.
- v2 완료 시 기능 추가는 `FeaturePlugin` 하나, 아키텍처 추가는 `VmArchitecturePlugin` 하나로 국소화된다.
