# ADR-0008: Phase 4 (`G-4`) 비동기 메쉬 호핑, 동기 협력 파이버, 그리고 Opt-in 하드닝

- **상태**: 채택 (Accepted, 구현 완료 2026-12-04 — `M4.0`~`M4.6` 완료, `G-4` 종결)
- **날짜**: 2026-12-04
- **관련 문서**: [SPEC.md](../SPEC.md) §4.2·§5, [RUNTIME_CONTRACT.md](../RUNTIME_CONTRACT.md) §1·§2.3·§3.1·§7, [IR.md](../IR.md) §4.17, [BENCH_GATES.md](../BENCH_GATES.md) §3.7·§4, [ADR-0001](./0001-node-cache-key-invariant.md), [ADR-0004](./0004-sync-fiber-default-preset.md), [ADR-0005](./0005-role-archetypes-and-chaos-canopy.md), [ADR-0007](./0007-phase3-polymorphic-mesh-and-chaos-v2.md), [THREAT_MODEL.md](../THREAT_MODEL.md) §5

---

## 배경

Phase 3(`M3.0`~`M3.3`, `G-3`) 종결 시점에 저장소에는 다음이 이미 갖춰져 있다.

1. **`async/await` 핵심 경로**: `AWAIT` IR, `runVm`의 `startAsync`/`scheduleResume`/`resumeAsync`, standalone `_sa`/`_ra`/`_sr`, `async.test.ts` differential 코퍼스. 따라서 Phase 4의 "정지·재개 구현"은 신규 런타임이 아니라 **계약 고정**이 주된 작업이다.
2. **`NodePool` pin/wipe**: `pins === 0` LRU `fill(0)` 퇴거(`M2.4`). 단, **epoch `refCount`와 per-call key/LUT는 아직 없다.**
3. **선언만 된 옵션**: `fiberInterleaving`·`perCallDecode`·`runtimeSynthesis`·`allowPreludeHop`·`aggressiveTrap`·`degradeOnTamper`는 `ObfuscateOptions`에 있지만 `true`면 `throw`한다(`assertSupportedOptions`). 조용히 무시된 하드닝 옵션은 호출자가 보호가 켜졌다고 믿게 만들므로 이 규칙은 유지한다.

Phase 4는 위 상태를 **동기 파이버 인터리빙 + 비동기 메쉬 호핑 + opt-in 하드닝**으로 확장하고, `G-4`의 판정 기준을 결정론적 지표와 커밋 리포트로 고정한다.

---

## 결정

### D32. 동기 협력 파이버와 Decoy (`fiberInterleaving`, `M4.3`)

- **기본값**: `hardened`는 **기본 ON**(`fiberSliceBudget: 128`, `decoyRatio: 0.35`), `balanced`는 **opt-in**(`profile.fiberInterleaving: true`; decoy는 `decoyRatio`를 명시해야 하며 상한 `0.15`), `fast`는 영구 비활성이다.
- **실행 모델 (단일 비즈니스 파이버 + 보조 슬라이스 인터리빙)**: 실제 `Promise`를 만들지 않고, 동기 트램펄린 안에서 단일 비즈니스 호출이 **mesh 노드 경계 safe point**에서 `fiberSliceBudget`(기본 `128` VM 명령) 단위로 maintenance/decoy 보조 슬라이스를 동기 인터리빙한다(다중 비즈니스 호출 간 스택 역전은 허용하지 않아 `INV-T1`/`INV-T4`를 보존한다).
  - **safe point**: `MESH_JUMP`/`CHAOS_JUMP`의 노드 전이·슬롯 리맵·`pc` 확정 직후이자 hop suspend 직전인 한 지점이다. 대상 `pc`가 현재 노드의 `handler` try 범위 안이면 건너뛴다(`blockIdAt`+`handlerAt`).
  - **정적 핫 노드 보호 (wire v5 불변)**: 새 ISA opcode나 와이어 필드를 추가하지 않는다. mesh 파티셔너가 hot edge의 노드 경계 횡단을 금지하고 `CHAOS_JUMP` 사이트를 cold block에만 두므로 **hot loop 내부에는 safe point가 존재하지 않는다**. packed·literal·unpacked 경로가 같은 판정을 공유한다.
  - **step 계수**: dispatch 1회(슈퍼옵 포함) = 1 VM step. 런타임은 로컬 잔여 카운터를 매 명령 감소시키고 safe point에서만 0 이하를 검사한다. fiber OFF 경로는 safe point 검사가 사라질 뿐 루프 형태와 방출 바이트가 같다.
  - **동기 전용**: `isAsync === true` 프레임은 슬라이스하지 않는다. async 구간의 인터리빙은 `M4.2` hop이 담당해 두 메커니즘의 순서 계약을 분리한다.
  - **fiber 종류**: ① 실제 비즈니스 연산(기존 노드 실행), ② maintenance 슬라이스(슬라이스당 `max(1, budget >> 5)` step의 로컬 키 스케줄; `M4.4` epoch 키 갱신 지점), ③ decoy 슬라이스(전용 scratch만 사용하는 순수 `Int32` 연산). maintenance/decoy는 business 슬롯·`NodePool`·무결성 상태를 읽거나 쓰지 않는다.
- **decoy 회계**: 실행 1회당 상태 1개를 두고, `ratioQ = round(decoyRatio * 65536)` 누적 credit에서 `target = floor(business * ratioQ / 65536)`만큼만 decoy를 실행한다. 따라서 `decoy / (business + maintenance + decoy) <= decoyRatio`가 보장된다. `decoyRatio` 범위는 `0..0.35`이고 비-hardened는 `<=0.15`다.
- **결정성**: 스케줄 순서와 decoy 선택은 `deriveSubSeed(seed, 'fiber')` 기반이며 wall clock·`Math.random()`을 쓰지 않는다. `runVm`은 `VmRunOptions.fiber = { budget, ratio, seed }`와 `onFiberSlice` 계측 훅을, standalone은 `EmitRuntimeOptions.fiber`를 받는다.
- **무할당**: scratch(`Int32Array(16)`)와 상태는 실행 시작 시 1회 만들고, 슬라이스 전환마다 새 배열·객체를 만들지 않는다.

### D33. 비동기 메쉬 호핑 (`asyncMeshHopping`, `M4.2`)

- **기본값**: `hardened` **기본 ON**(호출당 hop 상한 `8`), `balanced`는 opt-in(`profile.asyncMeshHopping: true`, 상한 `1..8`), `fast`는 비활성이다. `asyncHopBudget`은 `0..8` 범위 정수(`MAX_ASYNC_HOP_BUDGET = 8`)이며, `asyncMeshHopping: true`일 때는 `1..8`(생략 시 기본 `8`)을 요구한다.
- **적용 범위**: `isAsync === true`인 함수/엔트리에서, `MESH_JUMP`/`CHAOS_JUMP` 경계에서만 다음 노드 진입을 마이크로태스크로 넘긴다. **첫 `await` 이전에는 hop하지 않는다**(`INV-T3` 규칙 2). `allowPreludeHop: true`를 명시한 경우에만 예외를 허용하고 `metadata.profile.allowPreludeHop`에 표식한다.
- **노드 첫 방문 규칙**: 한 호출에서 이미 방문한 노드로 돌아가는 전이는 hop하지 않는다. 이 규칙이 루프 back-edge를 동기 트램펄린에 붙잡아 두므로, 핫 루프 내부 hop은 0건이고 호출당 hop은 `min(asyncHopBudget, 서로 다른 노드 수 - 1)`로 제한된다.
- **핸드오프 수단 (마이크로태스크 전용)**: 시드로 `queueMicrotask`와 `Promise.resolve().then`만 교차 선택하고, 네이티브 참조는 런타임 초기화 시 클로저로 1회 캡처한다(§4 CSP·네이티브 캡처 규약). 매크로태스크 큐(`MessageChannel`)는 `setTimeout` 상대 순서 왜곡 및 Node.js 미종료 핸들(`ref`) 위험을 피하기 위해 제외한다.
- **금지**: 핫 루프 내부 hop, 호출당 상한 초과, 동기 함수의 hop. `runVm`과 standalone emitter는 같은 hop 수·순서를 내야 한다.

### D34. `perCallDecode`는 Opt-in 전용 (`M4.4`)

- **기본값**: `hardened`를 포함한 모든 프리셋에서 **OFF**. `hardened`나 `balanced`에서 명시 opt-in할 수 있고, `keyBlinding: true`를 요구한다(`fast`는 프로필 override 불가). `RUNTIME_CONTRACT` §1.3의 "hardened가 활성화" 문구를 "명시 옵션에서만 활성화"로 수정한다. 이는 `SPEC` §4.2의 "Opt-in `perCallDecode`" 및 `ADR-0001`과 일치시킨다.
- **데이터흐름 (`M3.1` 상수 블라인딩 연계)**: `perCallDecode: false`(기본) 경로는 `M3.1`과 동일하게 언팩/초기화 시점에 상수 문자열을 1회 평문 디코드한다(`0 ns/op` 무회귀). `perCallDecode: true`일 때만 packed `_u`와 literal `_bs`가 `TAG_BLINDED_STRING`/`TAG_BLINDED_STRING_WTF8` 엔트리를 평문으로 풀지 않고 `{ masked bytes, maskSeed }` 레코드로 보존한다. wire v5는 바뀌지 않는다.
- **키와 프레임 로컬 LUT**: 호출 진입 시 `perCallKey = KDF(epochKey, epochId, fnId, callSeq)`를 1회 계산해 `CallFrame.perCallKey`에 저장하고, 상수 접근 시 블라인딩 바이트를 현재 노드 길이의 `CallFrame` 로컬 LUT(현재 에폭 `EpochState.luts`에 등록)로 지연 디코드·캐시한다. 전역·노드 공유 캐시에 쓰지 않으므로 `NodePool` 퇴거·재스폰과 무관하다(`P2-2`).
  - `perCallKey`는 **LUT 도메인 분리** 키다. wire 바이트는 컴파일 시 고정되므로 호출마다 다시 암호화할 수 없고, 키의 역할은 호출별 새 LUT·캐시 재사용 금지다(`ADR-0001`의 "LUT/디코드 어드레싱"과 일치).
  - 노드 전이 시 이전 노드 LUT를 `fill(0)`하고 버린다. 같은 호출에서 같은 상수를 반복 접근하면 1회만 디코드한다.
- **비용·계측**: 호출당 키 계산 1회 + 프레임/노드당 접근 상수 1회 디코드. `VmRunOptions.perCallStats`(standalone은 `perCallStats()`)로 `calls`/`decodes`/`bytes`/`refCount`/`activeLuts`/`wipes`를 노출하고, `reports/m4-percall.json`에 baseline 대비 `ns/op`·호출당 디코드 수·할당 바이트를 기록한다(M4.6 구현 완료).

### D35. Epoch Ref-Counted Wipe (`M4.4`)

- `perCallDecode`/Lv.2 LUT는 `EpochState { id, refCount, seq, luts }`에 묶는다. **프레임 진입 시 `refCount++`**, 정상 반환·`throw`·`releaseExecution`·async settle 시 `refCount--`하며, `0`이면 등록된 LUT 전체를 `fill(0)`으로 소거한다.
- 노드 전이와 프레임 종료에서도 해당 LUT를 즉시 `fill(0)`한다. 따라서 `refCount === 0` wipe는 잔여 LUT에 대한 안전망이다.
- `await`로 정지한 프레임은 pop되지 않으므로 자연스럽게 `refCount`에 포함된다. settle되지 않은 Promise는 **soft-cap**으로 누수를 허용하고, 새 epoch가 이전 epoch LUT를 재사용하지 않는다.
- `NodePool`의 pinned `node.code`는 epoch와 무관하므로 이 wipe가 건드리지 않는다. 두 수명 모델을 혼합하지 않는다.

### D36. Lv.2 런타임 합성 (`runtimeSynthesis`, `M4.5`)

- **Opt-in 전용**이며 CSP 기본 경로에서 제외한다. `new Function`은 **세션/에폭당 1회** 핸들러 조립에만 사용하고, 함수 호출·루프 반복마다 생성하는 것을 금지한다.
- **M4.5 범위**: 디스패처 전체가 아니라 **MBA 대상 산술 핸들러 3종(`ADD_I32`, `SUB_I32`, `BIT_XOR`)**을 합성한다. 소스는 시드 기반으로 마스킹한 문자열로 방출하고, IIFE 초기화 시 1회 디코드한 뒤 `new Function`으로 `{ [op]: (x, y) => ... }`를 만든다. MBA가 켜진 hardened에서는 같은 MBA 식을 합성 소스에 넣는다.
- **디스패처 골격은 static 유지**: 전체 `_dr` 합성은 수십 개 클로저 헬퍼 의존성과 static fallback 이중 방출로 크기·복잡도가 커지므로 M4.5에서 제외하고 후속 과제로 남긴다. 합성된 핸들러는 기존 static 디스패처가 호출한다.
- `new Function`이 차단된 타깃 환경에서는 원래 inline 식으로 **명시적 static 폴백**하고 **런타임 진단 상태**(`synthesisMode: 'synthesized' | 'fallback-static'`)에 기록한다(빌드 타임 `ObfuscateResult.metadata`와 혼동하지 않는다). 조용히 무시하지 않는다.
- `runtimeSynthesis: false`(기본) 방출 코드에는 `eval`, `new Function`, 문자열 `setTimeout`/`setInterval`, 동적 `import()`가 **0건**이어야 한다(정적 검사 게이트).

### D37. 탐지/대응 분리, 단일 정본 `profile`, 그리고 명시적 예외 (`M4.5`)

- **`profile` 단일 정본 & 호환 별칭 규칙**: Phase 4 노브의 단일 정본은 `ObfuscateOptions.profile`이다. 기존 최상위 옵션(`fiberInterleaving`·`perCallDecode`·`runtimeSynthesis`·`allowPreludeHop`·`aggressiveTrap`·`degradeOnTamper`)은 호환 별칭으로만 정규화하며, 최상위 옵션과 `profile` 값이 서로 충돌하면(예: `{ aggressiveTrap: true, profile: { tamperResponse: 'degrade' } }`, `{ fiberInterleaving: false, profile: { fiberInterleaving: true } }`) 즉시 오류로 거부한다. `aggressiveTrap: true`는 `tamperResponse: 'trap'`, `degradeOnTamper: true`는 `'degrade'`로 정규화한다.
- **기본 대응은 `passive`**다. `tamperResponse: 'degrade' | 'trap'`은 `hardened`에서만 명시적으로 켤 수 있고, 두 옵션(`degradeOnTamper`/`aggressiveTrap`)을 동시에 `true`로 주면 `Error`로 거부한다.
- **대응 정의**:
  - `passive`(기본): `INV-C1` 불일치 시 **통제된 `RangeError`로 실행을 중단**한다. `debugger`·무한 루프·프로세스 강제 크래시는 없다.
  - `degrade`: 불일치를 무시하고 변조된 코드를 그대로 실행한다(조용한 결과 오염). 명시적 opt-in에서만 동작한다.
  - `trap`: 방출 런타임에 `debugger;`를 실행한 뒤 `RangeError`를 던진다. opt-in 전용이며 `debugger` 문은 이 경로에만 등장한다.
- `allowPreludeHop`은 `asyncMeshHopping`이 켜진 경우에만 허용하고, 첫 `await` 이전 hop을 예외적으로 허용한다. `INV-T3` 규칙 2의 예외임을 `metadata.profile`에 남긴다.
- **도구 호환**: `passive`/`degrade` 방출 코드에는 `debugger` 문·무한 루프·강제 크래시가 없어야 하며, DevTools/Profiler/Coverage와 Sentry류 APM에서 실행이 중단되지 않아야 한다([THREAT_MODEL.md](../THREAT_MODEL.md) §5.2).

### D38. `G-4` 검증 체계 — 결정론 CI + 커밋 리포트

- **시맨틱(CI)**: `INV-T1 ~ T4` 전 항목, 3프리셋 × `async/await` + `hardened` 파이버, standalone ↔ `runVm` 체크섬 패리티, `fast` golden 불변.
- **결정론 성능(CI)**: 기능 OFF 경로가 G-3 기준선과 동일하고, 기능 ON 경로가 명령 수·크기 예산을 넘지 않는다. 3프리셋(`fast`/`balanced`/`hardened`) 전체 목표치를 통과한다.
- **벽시계**: `reports/m4-gates.json`(3프리셋 `ns/op`, fiber/hopping ON·OFF, 호출당 hop 수)로 판정하고 CI 하드 게이트에서는 제외한다(G-3 `A안`과 동일).
- **저항성**: `decoyRatio` 상한 준수, `passive`에서 `debugger` 0건, DevTools 호환성 확인.
- **비용 분해**: `reports/m4-percall.json`에 `perCallDecode` 비용을 기록한다.

---

## 프로필 스키마

`M4.0`은 아래 필드를 `MeshProfile`에 추가했고, 당시 동작이 없던 필드는 **명시적으로 거부**했다. `M4.2`~`M4.5`가 각 필드의 게이트를 해제했으며, `M4.5` 시점에 모든 필드가 배선됐다.

```ts
export type TamperResponse = 'passive' | 'degrade' | 'trap';

export interface MeshProfile {
  // ...Phase 3 필드...
  readonly asyncMeshHopping: boolean; // M4.2
  readonly asyncHopBudget: number; // M4.2, 0..8 (0 = off)
  readonly fiberInterleaving: boolean; // M4.3
  readonly fiberSliceBudget: number; // M4.3, default 128
  readonly decoyRatio: number; // M4.3, 0..0.35
  readonly perCallDecode: boolean; // M4.4, opt-in
  readonly runtimeSynthesis: boolean; // M4.5, opt-in
  readonly allowPreludeHop: boolean; // M4.5, opt-in
  readonly tamperResponse: TamperResponse; // M4.5, default 'passive'
}
```

- **프리셋 기본값**: `fast`는 전 필드 `false`/`0`/`128`/`'passive'`다. `M4.2`가 `hardened`의 `asyncMeshHopping`/`asyncHopBudget`을, `M4.3`이 `hardened`의 `fiberInterleaving: true`/`fiberSliceBudget: 128`/`decoyRatio: 0.35`를 켰다. `M4.5` 필드는 모든 프리셋에서 `runtimeSynthesis: false`/`allowPreludeHop: false`/`tamperResponse: 'passive'`가 기본이며, `balanced`/`hardened`의 명시 opt-in으로만 바뀐다. `balanced`는 `fiberInterleaving` opt-in이며 `decoyRatio`는 자동 승격하지 않는다(명시 시 `<= 0.15`).
- **유효성**: `asyncHopBudget ∈ [0, 8]`(정수; `> 0`은 `asyncMeshHopping` 필요, `asyncMeshHopping: true`에서 `0` 명시 거부·생략 시 기본 예산 `8` 승격), `fiberSliceBudget >= 1`(정수; 기본값 `128` 이외의 오버라이드는 `fiberInterleaving` 필요), `decoyRatio ∈ [0, 0.35]`(비-hardened는 `≤ 0.15`), `decoyRatio > 0`은 `fiberInterleaving` 필요, `allowPreludeHop`은 `asyncMeshHopping` 필요, `tamperResponse != 'passive'`는 `hardened` 전용.
- **와이어 불변**: Phase 4는 **wire v5를 유지**한다. fiber·hop·per-call key는 런타임 프레임 상태이지 와이어 필드가 아니다.

---

## 구현 단위

| 단위 | 범위 | 완료 조건 |
| :--- | :--- | :--- |
| **M4.0** | 본 ADR, 프로필 스키마, 옵션 계약, `SPEC`/`RUNTIME_CONTRACT`/`IR`/`BENCH_GATES` 갱신 | `tsc`, 프로필·옵션 테스트, `fast` golden 불변 |
| **M4.1** | `INV-T1~T4` 계약 스위트 + async/standalone 패리티 | 4블록 전 항목 통과, 기존 differential 무회귀 (`M4.1` 구현 완료) |
| **M4.2** | async mesh hopping (Mode B, 마이크로태스크 전용) | T1/T3, hop 계측, `fast`/`balanced` hop 0 (`M4.2` 구현 완료) |
| **M4.3** | 동기 파이버 + maintenance/decoy 슬라이스 인터리빙 | T1/T2, decoy 순수성·비율, 핫 루프 무영향 (`M4.3` 구현 완료) |
| **M4.4** | `perCallDecode` + epoch ref-count wipe | INV-C1 §1.3/§2.3, async 오염 0, 비용 리포트 (`M4.4` 구현 완료) |
| **M4.5** | Lv.2 synthesis, trap/degrade, `allowPreludeHop` | 옵션 e2e, passive `debugger` 0, CSP 정적 검사 (`M4.5` 구현 완료) |
| **M4.6** | `G-4` 리포트·문서 확정 | 3프리셋 게이트, `reports/m4-*.json` (`M4.6` 구현 완료) |

각 단위는 `tsc`·영향 테스트·배치 전체 스위트를 통과한 뒤 독립 커밋한다.

---

## 결과

- `fast`/`balanced`의 기본 실행 모델(단일 동기 트램펄린)은 유지되고, 파이버·호핑·per-call 디코드는 `hardened` 또는 명시 opt-in으로 격리된다.
- `INV-T1~T4`가 코드보다 먼저 고정되어, 파이버/호핑이 동기 시맨틱과 `finally` 우선순위를 깨면 즉시 실패한다.
- `perCallDecode`·Lv.2·trap/degrade는 기본 번들 크기·CSP·DevTools 호환성에 영향을 주지 않는다.
- `G-4` 판정은 G-3와 같은 결정론 지표 + 커밋 리포트 체계를 재사용한다.

### `G-4` 측정 결과 (`M4.6`, 2026-12-04, Node `v26.13.0`, seed 1)

커밋 리포트: [`reports/m4-gates.json`](../../reports/m4-gates.json), [`reports/m4-percall.json`](../../reports/m4-percall.json).

| 프리셋 | worst min+gzip | fiber slices (ON) | decoy share | hopping ON hop | prelude hop (기본 → opt-in) |
| :--- | ---: | ---: | ---: | ---: | ---: |
| `fast` | 2,112 B | 0 (미지원) | 0 | 0 | 0 → 0 |
| `balanced` | 7,323 B | 3 | 0.127 (≤ 0.15) | 2 | 0 → 2 |
| `hardened` | 10,473 B | 3 | 0.253 (≤ 0.35) | 2 | 0 → 2 |

> `ns/op` 벽시계는 기계·JIT 상태에 의존하므로 문서에 고정하지 않고 `reports/m4-gates.json`에만 기록한다(G-3 `A안`).

- `balanced`/`hardened` 모두 `standalone` 체크섬 패리티와 async 코퍼스 `parity`/`standaloneParity`가 참이다.
- `fast`/`balanced`/`hardened` 기본 방출의 `eval`/`new Function`/문자열 타이머/동적 `import()`/`debugger`는 모두 0건이다. `hardened` `trap`에서만 `debugger` 1건이 나타난다.
- Lv.2는 정상 환경에서 `synthesized`, `Function` 차단 환경에서 `fallback-static`으로 진단된다.
- `perCallDecode` 종료 상태는 `balanced`/`hardened` 모두 `refCount 0`·`activeLuts 0`이며, `standalone`도 같은 값을 기록한다.
- 핫 루프 fiber 슬라이스는 1건으로, 반복문 내부에 상시 safe point가 없음을 확인했다.
