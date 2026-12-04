# `vmify` 런타임 계약 명세서 (Runtime Contract)

> 본 문서는 `vmify`가 생성하는 모든 VM 메쉬 런타임이 **예외 없이 준수해야 하는 1급 불변식(Invariants)**을 정의한다.  
> 모든 백엔드(`Register`, `Stack`, 추후 `Wasm`)와 프리셋(`fast`, `balanced`, `hardened`)은 본 계약을 위반하는 최적화를 허용하지 않는다.  
> 근거: [CRITIQUE.md](./CRITIQUE.md) `C-1`, `C-2`, `H-4`, `N-3`, `N-4`, `N-5`, `N-9`, `N-10` / [ADR-0001](./adr/0001-node-cache-key-invariant.md) / [ADR-0004](./adr/0004-sync-fiber-default-preset.md) / [ADR-0005](./adr/0005-role-archetypes-and-chaos-canopy.md)

---

## 1. 1급 불변식 (First-Class Invariants)

### INV-C1: 캐시 키 경로 비의존성 (Path-Independent Cache Key)
1. 공유 노드 캐시(디코딩 LUT, 복호화된 바이트코드 뷰, 지연 생성된 노드 인스턴스)를 생성·인덱싱하는 키 `H`는 **런타임 실행 경로(분기 히스토리, 입력 인자 값)에 절대 의존해서는 안 된다.**
2. 기본 `H` 유도식은 다음 정적·결정적 요소만 사용한다. **키 유도 의존 그래프(Key-Derivation Graph)는 순환이 없는 DAG여야 하며**(컴파일러가 위상 정렬로 선행 노드를 확정), 선행 노드는 `nodeId` 오름차순으로 결합한다. *(주의: 비순환 제약은 정적 키 유도 그래프에만 적용되며, 런타임 `MESH_JUMP` 제어 흐름의 양방향·순환 전환은 허용한다.)*
   ```text
   H(node 0, epoch)   = KDF(moduleSeed ‖ 0 ‖ moduleStaticDigest ‖ epochCounter)
   H(node n, epoch)   = KDF(moduleSeed ‖ n ‖ digest(concat(pred_1..pred_k)) ‖ epochCounter)
   ```
   `moduleStaticDigest`는 모듈 정적 메타데이터의 다이제스트다.
3. `perCallDecode: true`를 명시한 호출에서 호출 단위 임시 키/LUT를 생성할 경우, 해당 상태는 **오직 현재 호출의 `CallFrame`에만 저장**하며 공유 노드 캐시에 절대 쓰지 않는다. 따라서 `perCallDecode`는 `NodePool` 노드 퇴거와 무관하다(`P2-2`). `hardened`를 포함한 모든 프리셋에서 기본값은 `false`다(`ADR-0008` `D34`).

### INV-T1: 동기 함수의 비동기 큐 삽입 금지
1. 원본 함수가 동기(`isAsync === false`)인 경우, **런타임이 제어 흐름을 양도(yield)하거나 비동기 완료를 대기해서는 안 된다.** 런타임 내부에서 `queueMicrotask`, `Promise.resolve().then`, `MessageChannel`, `setTimeout`, 비동기 스트림 API(`DecompressionStream` 등)를 사용해 재개를 미루는 것을 금지한다.
2. 원본 코드가 직접 호출하는 네이티브 비동기 API는 **fire-and-forget으로 허용**한다. 런타임은 그 완료를 기다리지 않고 반환값을 그대로 전달하며, 호출 자체를 차단하거나 래핑해 동작을 바꾸지 않는다.
3. 동기 함수의 `MESH_JUMP` 및(활성 시) 협력적 파이버 전환은 **동일 JS 콜스택 내 동기 트램펄린 루프**로만 수행한다.
4. 동기 함수 내 `throw`는 호출자에게 **즉시 동기 예외**로 전파되어야 하며, 절대로 rejected `Promise`로 변질되어서는 안 된다.

### INV-T2: 메쉬·파이버 경계 횡단 예외 및 `finally` 보존
1. `try/catch/finally` 블록이 여러 메쉬 노드 또는 파이버 슬라이스 경계를 가로지르더라도:
   - `finally` 블록의 실행 횟수와 순서,
   - `catch` 바인딩 변수 값,
   - `try`/`catch` 내부의 `return` vs `finally` 내부의 `return`/`throw` 덮어쓰기 규칙
   은 ECMAScript 네이티브 실행과 **100% 동일**해야 한다.
2. 이를 위해 `CallFrame`은 명시적 완료 상태(`abruptKind: NONE | THROW | RETURN`, `abruptVal`, `finallyStack[]`)를 유지하며, 트램펄린은 매 스텝/전환 시 완료 상태를 보존해 통합 예외 테이블(`ExceptionEntry[]`)로 디스패치한다.

### INV-T3: 비동기 메쉬 호핑 범위 및 첫 `await` 프렐류드 규칙
1. 비동기 메쉬 호핑(`queueMicrotask` / `Promise.resolve().then` / `MessageChannel`)은 오직 **`isAsync === true`** 함수에서만 허용된다.
2. ECMAScript 스펙상 `async` 함수도 **첫 번째 원본 `await` 이전 구간은 동기적으로 실행**되므로, **첫 번째 원본 `await` 이전 구간(동기 프렐류드)에는 비동기 호핑을 삽입하지 않는다.** (단, `hardened`에서 사용자가 `allowPreludeHop: true`를 명시적으로 켠 경우만 §3의 "의도적 비동등" 표에 따라 예외로 허용한다.)
3. 프리셋별 마이크로태스크 상대 순서 정책:
   - `fast`: 원본 `await` 지점 외 추가 비동기 호핑 금지 (마이크로태스크 순서 100% 동일).
   - `balanced`: 원본 `await` 이후 구간 중, 외부에서 관측 가능한 공유 상태 변이(전역/클로저 쓰기, DOM/외부 콜백 호출) 직전이 아닌 지점에 한해 제한적(3~8회) `queueMicrotask` 호핑 허용.
   - `hardened`: `await` 이후 메쉬 경계에서 `queueMicrotask` / `MessageChannel` 교차 호핑 허용 (외부 타이머/타 Promise와의 미세한 상대 순서 변화 가능성을 문서에 명시).

### INV-T4: 계약 검증 테스트 강제
- Phase 4 완료 및 모든 릴리스는 다음 4종 계약 테스트를 필수 통과해야 한다:
  1. **마이크로태스크 순서 스냅샷 테스트**: 동기/비동기 함수와 외부 `Promise.resolve().then` 간 로그 순서 비교.
  2. **`finally` 실행 로그 테스트**: 메쉬 경계·파이버 슬라이스 경계를 넘는 중첩 `try/catch/finally`의 실행 순서·횟수 및 `return`/`throw` 우선순위 검증.
  3. **동기 vs 비동기 예외 구분 테스트**: 동기 함수의 동기 `throw`와 `async` 함수의 rejection 전파 검증.
  4. **재진입·병렬성 스트레스 테스트**: 서로 다른 분기를 타는 입력의 연속 호출, 깊은 재귀, `Promise.all` 병렬 실행, 네이티브 콜백(`Array.prototype.map`, getter) 내부에서 동일 가상화 함수 재진입.

---

## 2. 프레임 스택 & 재진입 모델 (Frame & Re-entrancy Model)

단일 전역 배열 `slots[]`를 공유하면 재귀·병렬 `Promise`·네이티브 콜백 재진입 시 즉시 상태가 덮어써진다. `vmify` 런타임은 다음의 **독립 `CallFrame` 모델**을 강제한다.

### 2.1 `CallFrame` 구조
각 가상화 함수 호출(또는 재귀 호출)은 독립된 `CallFrame`을 할당받는다:

```ts
interface CallFrame {
  fnId: number;               // 현재 함수 IR ID
  nodeId: number;             // 현재 실행 노드 인덱스 (`VmFunction.nodes`; M2.0)
  code: Uint16Array;          // 현재 노드 코드 (프레임 커서; 전이 시 1회 재바인딩)
  consts: unknown[];          // 현재 노드 상수 풀 (프레임 커서)
  pc: number;                 // 현재 노드 바이트코드 오프셋
  slots: unknown[];           // 로컬 + 임시 레지스터 배열 (노드 간 공유, 슬롯 퍼뮤테이션 적용)
  stack?: unknown[];          // StackBackend 전용 평가 스택 (Stack 노드 진입 시 지연 생성)
  thisVal: unknown;           // 바인딩된 this
  newTarget: unknown;         // NEW 진입 시 생성자, 일반 CALL 시 undefined
  args: IArguments | unknown[];
  envCells: Cell[];           // 캡처된 상위 렉시컬 셀 배열
  abruptKind: 0 | 1 | 2;      // 0: NONE, 1: THROW, 2: RETURN
  abruptVal: unknown;         // 예외 객체 또는 반환값
  finallyStack: number[];     // 복귀 대기 중인 finally 블록 ID 스택
  epochId: number;            // 진입 시 고정된 노드 캐시 에폭 ID
  perCallKey?: number;        // hardened perCallDecode 전용 호출 키 (캐시 금지)
}
```

### 2.2 호출 및 재진입 시나리오별 동작
1. **VM → VM 직접 호출 (재귀 포함)**:
   - 동기 실행에서는 JS 콜스택을 소비하지 않고 **가상 호출 스택(`callStack: CallFrame[]`)**에 새 `CallFrame`을 push한다.
   - `maxCallDepth`는 임의 상수가 아니라 **대상 엔진의 실측 네이티브 재귀 한계 이상**으로 도출한다(Phase 0 V8/Node.js 실측: 단순 1-인자 `10,417`, 3-인자+2-로컬 `6,944`; 재실행 `10,402`/`6,934`). 기본값은 실측 최대값에 여유를 둔 `12000`이며, "네이티브 한계 × 0.8" 같은 **하향 마진은 사용하지 않는다**. 가상 스택은 힙을 사용하므로, 네이티브에서 동작하는 깊이를 보장하려면 상한이 네이티브 최대값 이상이어야 한다. 빌드 옵션 `maxCallDepth`로 재정의할 수 있으며, 산정 스크립트는 `packages/bench`에 둔다.
   - **힙 예산 분리**: `maxCallDepth`는 사용자 관측 재귀 깊이의 상한이고, 실제 메모리 폭주는 프레임당 바이트 × 허용 힙 예산으로 별도 제한한다. 힙 예산이 네이티브 최대값보다 낮은 환경은 보장 범위 밖임을 명시한다.
   - `callStack.length > maxCallDepth` 도달 시 `new RangeError("Maximum call stack size exceeded")`를 던져 무한 재귀 시 브라우저 프리징을 방지한다.
   - **허용 편차 방향**: 가상 스택은 힙을 사용하므로 네이티브 한계를 완전히 동일하게 재현할 수 없다. 목표는 "네이티브에서 동작하는 코드가 가상화 후에도 동작"이며, 그 역(네이티브에서 `RangeError`가 발생하는 깊이가 가상화에서는 성공)은 허용 편차로 본다. 한계를 **낮추는** 설정은 사용자 옵션으로만 허용한다.
2. **VM → 네이티브 콜백 → VM 재진입** (예: `arr.map(x => vmFn(x))` 또는 객체 getter/setter):
   - 외부 네이티브 호출이 다시 가상화 스텁으로 진입하면 **독립된 새 트램펄린 실행 컨텍스트(새 `callStack`)**가 시작되며, 기존 `CallFrame`과 상태를 공유하지 않는다.
3. **병렬 비동기 실행 (`Promise.all([vmAsync(a), vmAsync(b)])`)**:
   - 각 `async` 호출은 힙에 독립된 `AsyncExecutionState(callStack, resolve, reject)`를 소유한다.
   - `AWAIT` 시 현재 `CallFrame`이 그대로 정지(suspend)하고, `Promise.then(resume, rejectResume)`으로 정확히 자기 컨텍스트만 재개한다.

### 2.3 동시 실행 안전 에폭 폐기 (Ref-Counted Ephemeral Wipe)

> **상태**: `M4.4` 구현 완료(2026-12-04). `NodePool` pin/wipe와 epoch `refCount`/per-call LUT가 함께 배선되어 있다.

- `perCallDecode`/Lv.2 LUT를 제로화(Wipe)할 때, **동시에 실행 중이거나 `await`로 정지된 `CallFrame`이 해당 `epochId`를 참조 중일 수 있다.**
- 따라서 에폭 캐시 엔트리는 **`refCount`**를 유지한다:
  - 호출 진입 시 `epoch.refCount++`, 정상 반환 또는 예외 종료 시 `epoch.refCount--`.
  - 에폭 만료 후 **`epoch.refCount === 0`이 된 시점에만** LUT 배열을 `fill(0)`으로 제로화하고 참조를 해제한다.
  - **정지 프레임 보호**: `await`로 정지한 프레임도 `refCount`에 포함되므로, settle되지 않는 Promise에 걸린 프레임은 회수를 보류시킨다.
  - **관측 규칙**: 정지 프레임은 네이티브 `async` 함수가 대기 중일 때와 동일하게 스코프를 유지하므로 메모리 잔류 자체는 시맨틱상 정상이다. 다만 Wipe가 무기한 보류될 수 있으므로 에폭별 잔류 카운터를 유지하고, 개발 모드에서 2세대 이상 잔류 시 경고를 남긴다. 정지 프레임의 재개를 깨뜨리는 강제 제로화는 금지한다.

### 2.4 동적 노드 풀 수명 및 노드 Pin 규약 (`NodePool`, `P2-2`, `M2.4` 구현 완료)
§2.3의 `epoch.refCount`는 **에폭 캐시**의 수명을 보호하며, Phase 2(`M2.4`)의 `NodePool` LRU 퇴거는 **논리 노드**라는 별도 축의 수명을 다룬다. 상세 실링 공식·파이프라인 순서·단일 와이어 포맷(`version = 5`, `NODE_FLAG_SEALED = 8`, `FLAG_ISA = 32`, 구버전 v2~v4 제거)은 [IR.md](./IR.md) §4.13이 정본이다. `await` 정지 프레임이나 활성 호출 스택이 참조 중인 노드가 `fill(0)` Wipe되어 복호화되지 않은 버퍼를 실행하거나 스래싱하는 것을 막기 위해 **노드 단위 Pin 정책**을 강제한다:

1. **실링 범위 (`code-only`) 및 비파괴 복호화**:
   - `M2.4`의 실링은 분할 함수의 **`node.code`(`Uint16Array`) 전용**이며(`consts`·`permutation`은 평문 유지), `INV-C1` 다이제스트(`_vf` / `verifyProgramIntegrity`)는 **저장된 실링 암호문**을 해시한다.
   - `NodePool.acquire(fnId, nodeIndex)`는 저장된 `_P[fnId].n[nodeIndex].c`를 제자리에서 덮어쓰지 않고 **항상 새 `Uint16Array`로 복호화해 캐시**하므로 재검증과 Wipe 이후 재스폰이 깨지지 않는다.
2. **노드 `pins` 카운터, 자기 점프, 원자적 전이**:
   - `NodePool`의 각 논리 노드 엔트리(키: `fnId * 65536 + nodeIndex`)는 `pins: number`를 유지한다.
   - `CALL` / 함수 진입 시 진입 노드 `acquire(fnId, 0)`(`pins++`).
   - **자기 점프 (`targetIndex === prevIndex`)**: `MESH_JUMP`·`CHAOS_JUMP`·`catch`가 동일 노드로 돌아오는 경우 **`acquire`와 `release`를 모두 생략**해 `pins`가 `0`으로 떨어져 자기 퇴거되는 것을 막는다.
   - **타 노드 전이 (`targetIndex !== prevIndex`)**: 슬롯 리맵·혼돈 홉 실행을 마친 뒤 **`acquire(fnId, target)` → 비예외 프레임 커서 교체 → `release(fnId, prev)`** 순서로 원자적 전이하며, 중간 실패 시 `target` 핀을 롤백한다.
   - 정상 반환(`RET`) 및 예외 언와인드로 프레임이 pop될 때마다 해당 프레임이 보유한 노드 `release(f.fnId, f.nodeIndex)`(`pins--`).
3. **`await` 정지·재개 및 비동기 폐기 일괄 회수 (`releaseExecution`)**:
   - `await`로 정지한 프레임(및 그 호출 스택의 하위 프레임)은 정지 기간 동안 현재 `(fnId, nodeIndex)`의 노드 `pins`를 **유지**한다.
   - `drive`/`startAsync`/`resumeAsync`(standalone `_dr`/`_sa`/`_ra`)에서 rejection·내부 `RangeError` 등으로 `Execution`이 폐기·종료될 때 `frames`에 잔여 프레임이 있으면 **`releaseExecution(frames)`**가 모든 잔여 프레임의 `pins`를 일괄 회수한다. *(영원히 settle되지 않는 pending `Promise`는 §2.3과 동일하게 soft-cap 하에서 핀을 유지한다.)*
4. **퇴거 조건, 프리셋 기본값(`D13`), Soft-Cap 초과 허용**:
   - `maxResidentNodes`는 프리셋 유도 내부 기본값(`fast` 비활성, `balanced` `4`, `hardened` `4` — `max(2, 기본 K)` 이상으로 상시 스래싱 방지)을 쓰며, 테스트 훅(`VmRunOptions`/`EmitRuntimeOptions`)으로 재정의할 수 있다.
   - `acquire`와 `release` 양쪽에서 `pool.size > maxResidentNodes`를 검사해 가장 오래된 **`pins === 0`인 노드만** `entry.code.fill(0)` Wipe 후 LRU 퇴거한다(에폭 전체 폐기는 §2.3의 `epoch.refCount === 0` 조건을 병행 준수).
   - 모든 상주 노드가 `pins > 0`인 경우(예: 다수 동시 `await`가 서로 다른 노드에 정지)에는 강제 퇴거로 스래싱을 일으키는 대신 **`maxResidentNodes`를 일시적 soft-cap으로 초과 허용**하고, 이후 `release`로 `pins === 0`이 된 노드부터 즉시 회수한다.
5. **방어적 재개 확인 및 재진입 공유**:
   - `CALL` 복귀, 예외 복귀, `await` 재개 경로는 항상 `ensureNode(frame.fnId, frame.nodeIndex)` 불변식을 확인하고 커서를 재바인딩한다.
   - standalone은 IIFE 인스턴스당 단일 `NodePool`을 소유하고(로드 직후 `activeNodes === 0`), `runVm`은 `RuntimeContext` 단위 풀을 `VmRunOptions.pool`로 주입할 수 있다.
   - 네이티브 콜백 재진입과 `Promise.all` 병렬 비동기 호출은 런타임당 단일 `NodePool`을 공유한다.
6. **`perCallDecode`와의 독립성**: `hardened`의 `perCallDecode` 호출 단위 키는 `CallFrame.perCallKey`에만 저장되므로 `NodePool` 퇴거·재스폰과 무관하다.

### 2.5 두 런타임 구현의 동등성 (`runVm` ↔ standalone emitter)

`vmify`는 같은 ISA를 **두 번** 구현한다: 인프로세스 `runVm`(타입드 `switch`)과 문자열로 방출되는 standalone 런타임(`emitStandaloneRuntime`). 둘은 독립 구현이므로 다음을 계약으로 고정한다(`M2.0` 보완).

1. **프레임 커서**: 두 런타임 모두 `CallFrame.code`/`consts`에 **현재 노드**의 코드·상수 풀을 캐시하고, `CALL` 복귀·예외 언와인드·`MESH_JUMP`·`CHAOS_JUMP`(`M2.3`)·교차 `catch`에서만 재바인딩한다. `fn.nodes[nodeId]` 재해석은 전이 경로에 두지 않는다.
2. **전역·`env` 접근의 대칭성**: `env`는 `globals`와 달리 **확정된 외부 렉시컬 바인딩의 라이브 접근자**다. `LOAD_GLOBAL`은 `env` own-property → `globalLexical`/`globals` → `globalThis` 순으로 해석하고, `STORE_GLOBAL`도 `env`에 이름이 있으면 그쪽에 쓴다. `env`가 없으면(프로덕션 번들) `globalThis`만 사용한다. 불변 `env` 항목(`assignable: false`)에 대한 쓰기는 strict 여부와 무관하게 `TypeError("Assignment to constant variable.")`이며, `runVm`의 대응물은 `globalLexical`의 `const` 셀이다. 두 런타임은 이 의미를 동일하게 구현한다.
3. **패리티 강제**: `packages/core/test/emitter-parity.test.ts`가 `OPS` 전건을 두 런타임에서 실행해 결과·예외 타입을 비교하고, 픽스처가 모든 opcode를 덮는지 검사한다. 예외는 벤치 전용 사이드 테이블을 쓰는 `LEN`/`LOAD_IDX` 두 개뿐이며, 이 목록도 테스트가 고정한다.
4. **`π_k` 경계**: `M2.2`부터 노드 코드의 슬롯 피연산자는 그 노드의 `π_k` 공간에 있다. 두 런타임 모두 프레임 진입 시 인자·캡처 셀을 진입 노드 π로 설치하고, 비혼돈 경로(`MESH_JUMP`·교차 `catch`)에서는 `next[π_B[i]] = slots[π_A[i]]`로 1회 리맵한다. `M2.3` 혼돈 활성 함수에서는 `CHAOS_JUMP` 트램펄린이 `π_A → π_B` 슬롯 리맵과 프레임 커서 재바인딩을 일괄 수행한다(§6). `CALL` 복귀는 호출자의 노드가 바뀌지 않으므로 `retDst`를 그대로 쓴다. `preset-mesh.test.ts`와 `mesh-pi.test.ts`가 두 경로의 동등성을 고정한다.

### 2.6 StackBackend 평가 스택 (`G-2.5` — 보류 / Deferred)

> **상태**: 보류 (Deferred, 2026-12-03) — `StackBackend` 구현 보류 결정에 따라 현재 런타임에는 `CallFrame.stack`과 엔진 id `4`를 구현하지 않는다([ADR-0006](./adr/0006-stack-backend-and-mesh-plugin.md)). 아래 규약은 향후 스택 백엔드를 재도입할 때의 예약 계약으로 유지한다.

`StackBackend`가 소유한 노드(엔진 id `4`)는 `CallFrame.stack`을 **노드 로컬 스크래치**로만 사용한다. 상세 계약은 [IR.md](./IR.md) §4.15와 [ADR-0006](./adr/0006-stack-backend-and-mesh-plugin.md)을 따른다.

1. **지연 생성**: 스택 노드의 첫 스택 op에서 `stack = []`를 할당한다. 레지스터 노드 프레임은 `stack`을 갖지 않는다. `hasStack`은 사용 opcode에 스택 op가 있거나 어느 노드/함수의 `engine === 4`일 때만 참이며, false인 번들은 `stack` 필드·헬퍼를 방출하지 않는다.
2. **경계 높이 0**: 스케줄러는 모든 `terminator` 앞에서 스택을 슬롯으로 비운다. 따라서 `MESH_JUMP`/`CHAOS_JUMP`/교차 `catch`/`AWAIT`/`RET`에서 스택 값을 다음 노드나 재개 프레임으로 전달하지 않는다.
3. **예외 리셋**: 표현식 중간 예외로 남은 항목이 핸들러 실행을 오염시키지 않도록 `catch` 진입과 노드 전이에서 `stack.length = 0`을 수행한다. 두 런타임(`runVm`·standalone)은 동일하게 구현한다.
4. **검사 경계**: 런타임은 underflow/overflow를 검사하지 않는다(신뢰된 빌드 산출물). `StackBackend`의 정적 높이 검증·비용 모델을 통과한 노드만 엔진 4로 방출하며, 실패 시 노드 단위로 `RegisterBackend`에 폴백한다.
5. **비동기·풀**: `AWAIT`가 있는 노드는 스택 후보가 아니며, 정지 프레임에 스택 값이 남지 않는다. `NodePool`/에폭 Wipe는 코드·LUT만 대상으로 하고 스택 배열은 건드리지 않는다.

---

## 3. 관측 가능한 함수 메타데이터 & 스텁 규약

선택적 가상화(`"use vmify"`) 시 원본 함수를 대체하는 네이티브 스텁은 외부 코드·프레임워크 호환성을 위해 다음 규약을 따른다.

| 메타데이터 | 기본 정책 (`fast` / `balanced`) | `hardened` 정책 |
| :--- | :--- | :--- |
| **`fn.name`** | 원본 함수명 보존 (`Object.defineProperty` 또는 기명 스텁) | 옵션 `preserveMetadata`에 따름 (기본 `false`) |
| **`fn.length`** | 원본 필수 파라미터 개수(기본값/rest 이전) 보존 | 옵션 `preserveMetadata`에 따름 (기본 `false`) |
| **`fn.toString()`** | **원본 소스 미노출 (의도적 비동등)** — 최소 스텁 본문 반환 | 동일 (원본 소스 미노출) |
| **`Error` 타입·메시지** | `TypeError`, `ReferenceError`, `RangeError`, 사용자 예외 타입과 `.message` 100% 보존. 불변 외부 바인딩 쓰기는 `TypeError("Assignment to constant variable.")` | 동일 |
| **`Error.stack`** | **비동등 허용 (설계상 의도)** — 내부 VM 프레임 노출 | 동일 |
| **ESM `export` 경계** | `export function foo`, `export default`, `export let x`의 live binding 시맨틱 보존 (`M2.5` 양방향 `env` 브릿지: `configurable: false, enumerable: true`, `assignable` 분류, 인플레이스 스텁 생성, [IR.md §4.14](./IR.md)) | 동일 |
| **동기 프렐류드 실행 시점** | 네이티브와 동일 (첫 `await` 이전 구간은 동기 실행) | 동일. `allowPreludeHop` opt-in 시 첫 `await` 이전 hop을 허용한다(`INV-T3` 규칙 2 예외, `M4.5`) |

---

### 3.1 옵션 계약

- **Phase 4 옵션 정규화와 충돌 거부 (`M4.5`)**: `runtimeSynthesis`·`allowPreludeHop`·`aggressiveTrap`·`degradeOnTamper`는 모두 배선됐다. `profile`이 단일 정본이며 최상위 옵션은 호환 별칭으로만 정규화한다. `aggressiveTrap: true`는 `tamperResponse: 'trap'`, `degradeOnTamper: true`는 `'degrade'`가 된다. `aggressiveTrap`과 `degradeOnTamper` 동시 `true` 또는 최상위 옵션과 `profile` 간 상반된 값(예: `{ aggressiveTrap: true, profile: { tamperResponse: 'degrade' } }`, `{ fiberInterleaving: false, profile: { fiberInterleaving: true } }`)은 즉시 오류로 거부한다(`D37`). `degrade`/`trap`은 `hardened` opt-in 전용이고, `allowPreludeHop`은 `asyncMeshHopping: true`를 요구한다. `fiberInterleaving`(`M4.3`)·`perCallDecode`(`M4.4`)·`runtimeSynthesis`(`M4.5`)는 `profile` 별칭으로 정규화된다.
- **Phase 4 프로필 (`M4.0`~`M4.6`, [ADR-0008](./adr/0008-phase4-async-fiber-and-opt-in-hardening.md) `D32`~`D38`)**: `MeshProfile`은 `asyncMeshHopping`/`asyncHopBudget`(`M4.2`, `0..8`), `fiberInterleaving`/`fiberSliceBudget`/`decoyRatio`(`M4.3`), `perCallDecode`(`M4.4`), `runtimeSynthesis`/`allowPreludeHop`/`tamperResponse`(`M4.5`)를 선언한다. 기본값은 `hardened`의 `fiberInterleaving: true`/`fiberSliceBudget: 128`/`decoyRatio: 0.35`/`asyncMeshHopping: true`/`asyncHopBudget: 8`이며, 나머지는 `false`/`0`/`128`/`'passive'`다. 비활성 상태에서 예산(`asyncHopBudget`/`fiberSliceBudget`/`decoyRatio`)을 오버라이드하거나 `allowPreludeHop`을 `asyncMeshHopping` 없이 켜거나 `degrade`/`trap`을 `hardened` 밖에서 켜면 `RangeError`로 거부한다. 유효 프로필은 `metadata.profile`에 그대로 기록되고 wire v5는 바뀌지 않는다.
- **`preset` & `profile` (`M3.0` 구현)**: `fast`는 단일 통합 레지스터 엔진 + literal 출력, `balanced`/`hardened`는 아키타입 메쉬 + `π_k` + `INV-C1` + packed 출력을 사용한다(`M2.2`). `hardened`는 `preserveMetadata` 기본값이 `false`다. Phase 3(`M3.0`, [ADR-0007](./adr/0007-phase3-polymorphic-mesh-and-chaos-v2.md))부터는 `ObfuscateOptions.profile?: MeshProfileOverride` 중첩 선언형 오버라이드로 엔진 풀·패스 구성을 커스텀할 수 있으며 유효 프로필은 `metadata.profile`에 기록한다. `preset: 'fast'` + `profile` 조합과 `seal: true && integrity: false` 조합은 `RangeError`로 거부한다. `M3.1`부터 `balanced`/`hardened`는 `isaPermutation`·`keyBlinding`이 기본 `true`이고, `keyBlindingMode: 'utf16' | 'wtf8'`가 문자열 블라인딩 인코딩을 고른다.
- **`seed`**: 정규화되어 `metadata.seed`에 기록되며, `deriveSubSeed(seed, passName)`으로 패스별(`pack`, `pi:`, `M2.3` `chaos:`) 독립 PRNG 스트림을 유도한다.
- **strictness (`M2.5`)**: selective 타깃은 원본 `sourceType`과 무관하게 항상 strict 모듈로 lowering된다. 따라서 sloppy 스크립트의 조용한 쓰기 실패(예: 명명 함수식 이름 대입)와 `this` 박싱은 보존되지 않으며, `M2.5` `env` 브릿지 계약은 **ESM과 `"use strict"` 스크립트** 범위다.

---

## 4. CSP & 네이티브 API 캡처 규약

1. **CSP-Safe 기본 보장**:
   - `runtimeSynthesis: false`(기본값)일 때 생성되는 모든 런타임 코드는 `eval`, `new Function`, 문자열 `setTimeout`/`setInterval`, `import()` 동적 문자열을 **절대 포함하지 않는다.** Lv.2 합성은 `M4.5` opt-in 전용이며 CSP 기본 경로에서 제외한다(`ADR-0008` `D36`).
   - 엄격한 CSP(`script-src 'self'` / `'strict-dynamic'`, `unsafe-eval` 미허용) 환경에서 무오류 동작해야 한다.
2. **비침습적 네이티브 참조 캡처**:
   - 런타임 초기화 시점(standalone IIFE 시작 및 `runVm`의 `packages/core/src/runtime/{chaos,pool}` 모듈 로드)에 핵심 네이티브 참조(`Promise`, `queueMicrotask`, `Object`, `Reflect`, `TypeError`, `ReferenceError`, `RangeError`, `Uint8Array`, `atob`, 그리고 `MapQueue-VM` 또는 `M2.4` `NodePool` 포함 시 `Map` 및 `Map.prototype.{forEach,delete,set,get,has}`)를 지역 클로저 변수에 1회 캡처한다.
   - 이후 페이지 스크립트나 분석 에이전트가 전역 객체나 프로토타입을 몽키패칭하더라도 런타임 내부 동작의 안정성을 유지한다.

---

## 5. 동기 패커 계약 (`M2.1a`)

1. **동기 초기화**: `emitStandaloneRuntime(..., { packed })`의 디코더는 `eval`/`new Function`/비동기 API 없이 실행 전에 `_P`를 완성한다(`INV-T1`).
2. **포맷 정본**: 와이어 포맷은 [IR.md](./IR.md) §4.10·§4.13·§4.16이 정본이다. Pre-1.0 단계에서는 단일 현행 버전(현재 `M2.4` `version = 4`, `M3.1`에서 문자열 블라인딩 태그 8·9를 포함한 `version = 5`로 1회 갱신)만 유지하며 구버전 하위 호환 분기를 두지 않는다. 참조 디코더(`unpackProgram`)는 버전 불일치·truncation·잘못된 back-distance를 `RangeError`로 즉시 실패시키며, 에미트된 런타임 `_u`는 최소 크기 유지를 위해 버전 검사만 수행한다.
3. **키의 성격**: `key = deriveSubSeed(seed, 'pack')`은 번들에 포함된다. 이는 정적 분석 비용을 올리는 난독화이지 기밀성이 아니다.
4. **등가성**: `packProgram`은 압축 결과가 원본보다 작을 때만 LZSS를 사용하고, literal 경로와 동일한 `VmProgram` 의미를 보존해야 한다. `emitter-parity`가 모든 opcode 픽스처를 literal/packed 두 경로로 실행해 이를 검증한다.
5. **결정성**: 같은 seed·같은 `VmProgram`은 같은 payload를 만들고, 다른 seed는 다른 payload를 만든다. 패스별 키는 `deriveSubSeed`로 분리한다.

---

## 6. Chaos Canopy v1 실행 계약 (`M2.3` 구현 완료)

> 상세 데이터 모델·엔진 전이표·전단사 증명·와이어 포맷 v3는 [IR.md](./IR.md) §4.12 및 [ADR-0005](./adr/0005-role-archetypes-and-chaos-canopy.md) §2가 정본이다. 본 절은 혼돈 경계 실행이 지켜야 할 런타임 계약을 고정한다.

1. **`INV-T1` 100% 동기 준수 (`GenPingPong-VM` 포함)**:
   - Engine `0`(`BraidQuandle-VM`), Engine `1`(`MapQueue-VM`), Engine `2`(`GenPingPong-VM`), `M3.2` Engine `3`(`CombinatorSpine`), Engine `4`(`InvertibleDag`)는 모두 **동기 트램펄린 루프 내부에서만** 완결된다.
   - `GenPingPong-VM`은 동기 `function*` 제너레이터의 `.next(v)` 호출만 사용하며, `async function*`·`Promise`·`queueMicrotask`를 일절 생성하지 않는다. 따라서 `isAsync === false` 함수에서도 마이크로태스크 삽입이 `0`건이다.
2. **`P2-3` 교차 1회용 무상태(Ephemeral Per-Transition) 및 `salt16` Forward 결합 (`D9`, `P2-27`)**:
   - 모든 혼돈 엔진의 작업 상태(브레이드 콴들 4-레인 `c[0..3]`, 임시 `Map` 큐, 지역 `function*` 제너레이터 인스턴스 쌍, `CombinatorSpine`의 고정 `Int32Array` 힙, `InvertibleDag`의 `DagPlan`)는 `CHAOS_JUMP(edgeId, salt16)` 진입 시 홉 `0`의 16비트 피연산자를 `salt16 >>> 0`으로 zero-extend한 32비트 `salt`와 `ticket`으로부터 `s0 = (ticket ^ Math.imul((salt ^ 0xa5a5) | 1, 0x9e3779b1)) >>> 0`으로 새로 생성되고, `slots[]` 재배치와 `out32` 반환 직후 즉시 폐기된다. `DagPlan`은 빌드 불변 sidecar(`EmitRuntimeOptions.chaosPlans`/`VmRunOptions.chaosPlans`)로만 전달하며 와이어에 싣지 않는다.
   - 다중 홉에서는 중간 홉의 32비트 `out32`가 다음 홉의 `salt`로 연쇄 전달된다.
   - **Fallback 재합성 (`P2-24`, `P2-25`)**: 엔진 강등이 발생한 홉은 동일 `π_A → π_B`와 목표 `out32`를 유지한 채 새 엔진의 `prog`/`ticket`으로 재합성된다. 해당 홉의 `out32`가 다음 홉의 `salt`이므로 이후 홉의 `prog`/`ticket`은 바뀌지 않는다.
   - 모듈·노드·엔진 클로저에 호출 간/전이 간 가변 상태를 보존하는 것을 금지한다. 재귀, 네이티브 콜백 재진입, `Promise.all` 병렬 실행, `NodePool` LRU Wipe 및 재스폰에서 상태 간섭이 발생하지 않는다.
3. **비예외 순수 연산, 범위 마스킹, `SlotFile` 종류 보존 (`D9`, `P2-16`, `P2-17`, `P2-27`)**:
   - 구조 검증 및 emit-time assertion이 `nodes.length > 0`과 모든 `node.code.length > 0`을 선행 보장한 상태에서(`% 0` 방지), 최종 홉 출력 `out32`는 트램펄린에서 즉시 `node = (out32 >>> 16) % nodes.length`, `pc = (out32 & 0xffff) % nodes[node].code.length`로 범위 마스킹한다. 변조·이식된 `ticket`/`salt16` 입력에서도 `TypeError`를 던지지 않고 유효 범위로 접어 비예외 계약을 유지한다.
   - 혼돈 엔진은 `slots[]` 입력과 **동일한 `SlotFile` 종류**(`Array` / `Int32Array` / `Float64Array`)를 반환해, 입력 `SlotFile` 종류가 허용하는 값과 시맨틱(`Array`의 임의 JS 값 `NaN`/`-0`/`BigInt`/객체/심볼, `Int32Array`의 32비트 정수 절단, `Float64Array`의 부동소수점)을 변형 없이 위치만 `π_A → π_B`로 재배치한다.
   - 비진입 노드(`k ≥ 1`)의 평문 `y`(`permutation[]`)는 혼돈 활성 시 생략되므로, 프레임 진입 시 인자·캡처 셀 설치만 `nodes[0].y`를 참조한다(교차 `catch` 핸들러가 존재하면 함수 단위로 비혼돈 경로로 fallback).
4. **와이어 포맷 v4 & `INV-C1` 무결성 파이프라인 (`P2-17`, `P2-23`, `P2-26`, `M2.4`)**:
   - Pre-1.0 단일 버전 정책에 따라 Writer는 항상 `version = 5`를 쓰고(`FLAG_CHAOS = 16`, `FLAG_ISA = 32`, `NODE_FLAG_SEALED = 8`), Reader(`unpackProgram`·standalone `_u`)는 `version !== 5`를 `RangeError`로 거부한다.
   - `runtime/integrity.ts`와 standalone `_vf`는 `fn.chaos`가 존재할 때 **노드 0 이전 초기 시드**에 `digestChaos(fn.chaos, DIGEST_SEED)`를 혼합한 뒤 노드 체인을 검증한다(`fn.chaos` 부재 시 기존 체인과 바이트 동일). 컴파일러 초기 계산(`backends/register.ts`)과 선택 모드 함수 id 재배치(`prepared.ts`) 모두 `fn.chaos` 생성 이후 `computeDigestChain(nodes, fn.chaos)`를 호출해야 하며, 변조 감지 시 즉시 `RangeError`를 던진다.
5. **단일 소스 & 두 런타임 패리티 (`D7`, `P2-13`, `P2-18`, `M3.0`/`M3.2` 확장)**:
   - 컴파일러 합성기와 `runVm`은 `packages/core/src/runtime/chaos/`의 **단일 TS 소스**를 공유하고, standalone emitter는 고정 `(engine, slots, ticket, salt, prog)` 벡터로 `emitter-parity.test.ts`에서 패리티를 잠근다.
   - `MapQueue-VM`은 §4.2에서 캡처한 `Map` 내장 메서드를 `.call`로 호출하고, 미사용 혼돈 엔진은 standalone 출력에서 트리셰이킹한다.
   - **Phase 3 (`M3.0`/`M3.2`, [ADR-0007](./adr/0007-phase3-polymorphic-mesh-and-chaos-v2.md)) 확장 계약**: 모든 혼돈 엔진은 `ChaosEnginePlugin` 1파일 디스크립터로 통합되어 자동 패리티 하네스의 검증을 받는다. `M3.2`에서 추가되는 `3: CombinatorSpine`(제로 할당 `Int32Array` 힙, 정적 스텝 상한)과 `4: InvertibleDag`(시드별 `DagPlan` 기반 JS AST 합성 + Kerckhoffs Judo 순수 `Int32` 연산 납치)도 `INV-T1` 100% 동기·무상태·비예외 범위 마스킹·`SlotFile` 보존 계약을 동일하게 준수한다. `DagPlan`은 와이어 필드가 아니라 `chaosPlans` sidecar로 전달하며, `M3.2c`의 납치 후보는 IR에 존재하는 `ADD_I32`/`SUB_I32`/`BIT_XOR`로 한정한다(IR `ROTL` 없음).

---

## 7. 동적 슈퍼오퍼 · 방출 전용 핸들러 변이 실행 계약 (`M3.3` 구현 완료)

> 상세 ABI·사이트 규칙·프리셋 배분은 [ADR-0007](./adr/0007-phase3-polymorphic-mesh-and-chaos-v2.md) `D30`·`D31`과 [IR.md](./IR.md) §4.16이 정본이다.

1. **동적 슈퍼오퍼 (`dynamicSuperops`, `balanced`/`hardened`)**:
   - id `128..135`는 영구 `OPS`가 아니라 `VmProgram.superops`의 임시 스펙이며, `enc`/`dec`의 256-엔트리 엔진별 전단사에 포함된다. 스펙은 `{ id, operands, steps: { op, dst, inputs }[] }`이고 `dst`/`inputs`는 피연산자(`operand`) 또는 핸들러 로컬 임시 변수(`temp`)다.
   - 각 스텝은 정규 `Op`와 동일한 시맨틱·`ToInt32` 규칙을 따르며, 단일 사용 중간 레지스터는 로컬 임시 변수로 접힌다. 스텝은 분기·예외·호출을 포함하지 않는다.
   - `runVm`은 `dec_e`로 물리 opcode를 논리 id로 복원한 뒤 `program.superops`(또는 `VmRunOptions.superops`)에 해당 스펙이 있으면 스텝을 순차 실행한다. standalone literal/packed는 물리 `case enc[id]:`로 인라인해 같은 결과를 낸다.
   - `instructionSize`/`validateProgram`/`relocateCode`/`permuteCode`/`analyzeProgram`/`collectUsedOpcodes`는 테이블을 선택적으로 조회한다. 테이블이 없는 프로그램의 바이트·동작은 변하지 않는다.
2. **방출 전용 핸들러 변이 (`handlerMba`/`mergedHandlers`, `hardened`)**:
   - 두 기능은 standalone JS 방출 구조만 바꾸며 와이어·`runVm` 시맨틱을 바꾸지 않는다. `enc`의 엄격 전단사와 `dec_e` 모호성 `0`은 유지된다.
   - MBA는 `ADD_I32`/`SUB_I32`/`BIT_XOR`에 한정하고 타입/`Int32` 가드로 모든 JS 입력(`NaN`/`undefined`/소수/문자열/`BigInt`/`valueOf`)에서 네이티브와 동일해야 한다. 병합 핸들러는 같은 피연산자 시그니처(`W,R,R`/`W,R`/`W,C`/`W`)의 스칼라 op를 fallthrough로 묶고 MBA를 보존한다(핫 루프는 인라인 동적 슈퍼오퍼로 실행).
   - 플래그 OFF 경로는 기존 방출 바이트와 100% 동일해야 하며, `fast`/`balanced` golden은 불변이다.

---

## 8. Phase 4 파이버·호핑·per-call 실행 계약 (`M4.0` 설계 확정)

> 상세 결정·프리셋 배분·마일스톤은 [ADR-0008](./adr/0008-phase4-async-fiber-and-opt-in-hardening.md) `D32`~`D38`과 [IR.md](./IR.md) §4.17이 정본이다. 본 절은 런타임이 지켜야 할 경계만 고정한다.

1. **동기 협력 파이버 (`fiberInterleaving`, `M4.3`)**:
   - `isAsync === false` 함수에서 단일 비즈니스 호출의 파이버 전환은 **동일 JS 콜스택의 동기 트램펄린**으로만 수행하며, `Promise`·`queueMicrotask`·`MessageChannel`을 생성하지 않는다(`INV-T1`). `isAsync === true` 프레임은 슬라이스하지 않고 `M4.2` hop에 맡긴다.
   - 양보 지점은 `MESH_JUMP`/`CHAOS_JUMP` 전이 직후 safe point 하나이며, 대상 `pc`가 `handlers` try-범위 안이면 건너뛴다(`INV-T2`). hot edge는 노드 경계를 넘지 않고 `CHAOS_JUMP`는 cold block에만 생기므로 **hot loop 내부 safe point는 구조적으로 0건**이며, 별도 와이어 플래그 없이 packed·literal 경로가 같은 판정을 쓴다(wire v5 불변).
   - dispatch 1회(슈퍼옵 포함) = 1 VM step. 로컬 잔여 카운터를 매 명령 감소시키고 safe point에서만 `<= 0`을 검사한다. fiber OFF 경로는 방출 바이트가 바뀌지 않는다.
   - Maintenance/decoy 보조 슬라이스는 business 슬롯을 읽지 않고 전용 scratch에만 쓰며, 출력·부작용이 0이어야 한다. maintenance는 슬라이스당 `max(1, budget >> 5)` step, decoy는 `ratioQ = round(ratio * 65536)` 누적 credit으로 `decoy / (business + maintenance + decoy) <= ratio`를 보장한다. 비율 상한은 `hardened 0.35`, opt-in `balanced 0.15`, `fast 0`이다.
   - 슬라이스 상태(`Int32Array(16)` scratch 포함)는 실행 1회당 한 번만 만들고, 슬라이스마다 새 배열·객체를 만들지 않는다.
   - `runVm`은 `VmRunOptions.fiber = { budget, ratio, seed }`와 `onFiberSlice` 계측 훅을, standalone은 `EmitRuntimeOptions.fiber`를 받는다. 같은 정책에서 같은 슬라이스 수·회계·체크섬을 내야 한다.
2. **비동기 메쉬 호핑 (`asyncMeshHopping`, `M4.2`)**:
   - `MESH_JUMP`/`CHAOS_JUMP` 경계에서만, `isAsync === true` 함수/엔트리에 한해 핸드오프한다. 첫 `await` 이전 hop은 금지하며, `allowPreludeHop: true` 명시 시에만 예외를 허용하고 프로필에 표식한다(`INV-T3`).
   - 핸드오프 수단은 **마이크로태스크 전용(`queueMicrotask` / `Promise.resolve().then`)**으로 시드 교차 선택하고 네이티브 참조를 1회 캡처한다(`MessageChannel`은 매크로태스크 순서 왜곡 및 Node.js 핸들 누수 방지를 위해 제외). 호출당 상한(`asyncHopBudget`, 최대 `8`)을 넘기지 않으며, 한 호출에서 이미 방문한 노드로의 전이는 hop하지 않아 루프 back-edge hop이 0건이다.
   - `runVm`은 `VmRunOptions.asyncHops`, standalone은 `EmitRuntimeOptions.asyncHops`(`{ budget, seed }`)를 받고, 같은 정책에서 같은 hop 수·순서·체크섬을 내야 한다. hop은 `CallFrame.awaited`/`hops`/`visitedNodes` 런타임 상태만 사용하며 와이어 v5를 바꾸지 않는다(`M4.2` 구현 완료).
   - `runVm`과 standalone emitter는 같은 hop 수·순서·체크섬을 내야 한다.
3. **`perCallDecode`와 epoch wipe (`M4.4`)**:
   - `perCallDecode`는 opt-in 전용이며 `keyBlinding: true`를 요구한다. `perCallDecode: false`(기본)는 기존 `M3.1` 언팩 시 1회 평문 디코드를 유지하고, `perCallDecode: true`일 때만 packed `_u`/literal `_bs`가 `TAG_BLINDED_STRING`/`TAG_BLINDED_STRING_WTF8`을 `{ masked bytes, maskSeed }` 레코드로 보존한다. wire v5는 바뀌지 않는다.
   - 호출 진입 시 `perCallKey = KDF(epochKey, epochId, fnId, callSeq)`를 계산해 `CallFrame`에 저장하고, 상수 접근 시 현재 노드 길이의 `CallFrame` 로컬 LUT로 지연 디코드·캐시한다(공유 노드 캐시 미사용). `perCallKey`는 호출별 LUT 도메인을 분리하며, 노드 전이·프레임 종료 시 해당 LUT를 `fill(0)`한다.
   - `EpochState.refCount`는 프레임 진입·정상 반환·`throw`·`releaseExecution`·async settle에서 증감하고, `0`일 때 등록된 LUT 전체를 `fill(0)`한다. 정지 프레임은 계수에 남고, settle되지 않는 Promise는 soft-cap으로 누수를 허용한다.
   - `VmRunOptions.perCallStats`/standalone `perCallStats()`가 `calls`/`decodes`/`bytes`/`refCount`/`activeLuts`/`wipes`를 노출한다(`M4.4` 구현 완료).
   - `NodePool`의 pinned `node.code`는 epoch wipe 대상이 아니다.
4. **Opt-in 하드닝 (`runtimeSynthesis`/`tamperResponse`/`allowPreludeHop`, `M4.5`)**:
   - `runtimeSynthesis: false`(기본) 경로에는 `eval`/`new Function`이 0건이어야 한다. Lv.2는 세션/에폭당 1회만 조립하고, M4.5 범위는 MBA 대상 산술 핸들러 3종(`ADD_I32`/`SUB_I32`/`BIT_XOR`)이다. 차단된 타깃 환경에서는 inline 식 static 폴백으로 전환하며 **런타임 진단 상태**(`synthesisMode: 'synthesized' | 'fallback-static'`)에 기록한다.
   - `tamperResponse` 기본값은 `passive`다. `passive`는 `INV-C1` 불일치 시 통제된 `RangeError`로 중단하며 `debugger`·무한 루프·프로세스 강제 크래시가 없다. `degrade`는 검증을 무시하고 변조 코드를 실행하고, `trap`은 `debugger;` 후 `RangeError`를 던진다. `degrade`/`trap`은 `hardened` opt-in 전용이며 상호 배타다.
   - `allowPreludeHop`은 `asyncMeshHopping: true`에서만 허용하고 첫 `await` 이전 hop을 예외 허용한다. 이는 `INV-T3` 규칙 2의 명시적 예외이며 `metadata.profile`에 남긴다.
