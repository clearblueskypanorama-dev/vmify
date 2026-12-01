# `vmify` 벤치마크 및 Phase 통과 게이트 (Benchmark Gates)

> 본 문서는 `vmify`의 성능·크기·저항성 측정 기준선과 각 Phase 완료를 승인하는 정량 게이트를 정의한다.  
> 근거: [CRITIQUE.md](./CRITIQUE.md) `H-1`, `H-2`, `D-3`, `D-4` / [ADR-0003](./adr/0003-spike-gate-and-budgets.md)

---

## 1. 기준선(Baseline) 정의

- **실행 속도 기준선 (`1.0×`)**: 동일 입력과 동일 알고리즘을 실행하는 **비난독화 네이티브 JS**의 중앙값(median) 실행 시간 (기준 환경: Node.js v26 / V8, 워밍업 후 다회 측정).
- **측정 메타데이터**: 모든 기준선은 엔진/버전/플래그, `warmup`/`samples`, 실행 간 중앙값 범위를 함께 기록한다. 단일 실행값을 목표치로 확정하지 않는다.
- **번들 크기 기준선**: 모든 크기 지표는 **3종(raw / minified / min+gzip level 9)**을 함께 기록한다.
- **함수당 팽창 배수 (Per-Function Expansion Ratio)**:
  ```text
  ExpansionRatio(fn) = (size_min_gzip(bundle_with_fn) - size_min_gzip(runtime_only))
                       / size_min_gzip(original_fn)
  ```
  런타임 고정 비용과 가상화 대상 함수별 페이로드 증가량을 분리해 측정한다.

> **주의 (잠정 수치 원칙)**: 아래 표의 속도·크기 수치는 모두 **잠정 목표(Provisional Target)**이다. **Phase 1 디스패처 스파이크 게이트(`G-1`)** 실측 완료 후, 실측 데이터에 근거해 최종 목표치를 확정(Locked)한다.

---

## 2. Phase 1 공식 게이트 — 디스패처 스파이크 벤치 (`G-1`)

Phase 2(메쉬 분할·다형성 확장)에 착수하기 전에 **반드시 통과해야 하는 공식 마일스톤**이다.

### 2.1 스파이크 구성
- **범위**: 단일 `RegisterBackend`, 핵심 핸들러 ~35개(상수·이동·산술/비트·배열 인덱싱·비교·분기·함수 반환 + `CALL`/`NEW`/`MAKE_CLOSURE`/`CELL_*`/`THROW`/`END_FINALLY`/`GET_ARGS`), 밀집 `switch (op)` + 로컬 변수 캐싱.
- **핸들러 집합과 시맨틱 게이트의 대응**: `G-1`이 요구하는 시맨틱(내부 클로저·읽기 전용 외부 캡처·`try/catch`)을 실행할 수 있는 최소 집합을 포함한다. 핸들러를 줄여야 하면 해당 시맨틱 항목을 `G-2`로 이동하고 게이트 문구를 함께 수정한다(`N-7`).
- **벤치마크 커널 3종**:
  1. `k-int-hash`: 정수·비트연산 집중 루프 (SHA-256 라운드 / FNV-1a 변형, 100k iterations)
  2. `k-array-scan`: 배열 순회·조건 누적 루프 (100k elements)
  3. `k-branch-fsm`: 분기가 많은 상태 머신 루프 (50k transitions)

### 2.2 필수 산출물: 명령어당 비용 분해표 (Cost Breakdown)
차분 벤치마크(기능을 하나씩 토글)로 명령 1개당 오버헤드 비중을 분해 기록한다:

| 비용 항목 | 측정 방법 | 목표/관찰 포인트 |
| :--- | :--- | :--- |
| **`dispatch`** | 최소 no-op/increment 루프 `switch` 비용 | V8 TurboFan 점프 테이블 생성 여부 확인 |
| **`decode`** | 고정 폭 바이트 vs varint vs 롤링 XOR 추가 시 증가분 | 핫 루프 바이트코드의 디코딩 비용 상한 확인 |
| **`slot`** | 직접 인덱스 vs 퍼뮤테이션(컴파일 타임 치환 검증 = 0%) | 런타임 치환 비용이 실제로 0인지 실증 |
| **`key-update`** | 롤링 키/체크섬 갱신 토글 시 증가분 | 루프 내부 키 갱신 빈도 조절 근거 확보 |

### 2.3 `G-1` 통과 기준
- `k-int-hash` 및 `k-array-scan`에서 기본 Register VM(MBA·Decoy 비활성, 슈퍼오퍼 적용 전/후 비교)이 **네이티브 대비 `≤ 20×`** 달성 (슈퍼오퍼 적용 시 `≤ 15×` 지향).
- **미달 시 조치**: Phase 2로 진행하지 않고 바이트코드 인코딩(고정 16/32비트 워드 vs varint), `Int32Array` 캐싱, 슈퍼오퍼 패턴, 루프 로컬 변수 배치를 우선 재설계한다.

> **`G-1` 스파이크 측정 (2026-12-01):** 고정 16비트 워드 + 밀집 `switch` + 단일 `unknown[]` 슬롯 기준으로 기본 VM은 `k-int-hash` 39.3×, `k-array-scan` 18.9×, `k-branch-fsm` 50.2×였다. 융합 슈퍼오퍼 7종을 적용하면 27.9×, 14.7×, 36.2×로 개선되지만(1.29~1.41×) `≤ 20×`에는 도달하지 못한다. 실행 instruction당 비용은 약 8.7~12.0 ns이고, 융합은 instruction을 36~42% 줄여도 dispatch당 비용이 올라 시간은 29~41%만 줄어든다. **`≤ 20×`는 이 플랫폼에서 달성 가능한 값이 아니므로 기준선 재설정이 필요**하며, 확정 전에는 Phase 1 본 구현을 시작하지 않는다([PHASE1_SPIKE.md](./PHASE1_SPIKE.md), 선행 사례 비교 포함).

---

## 3. 크기 예산 및 동기 안전 압축 게이트 (`G-2`)

롤링 XOR 암호화 직후에는 엔트로피가 최대치에 가까워 HTTP gzip 효율이 상실된다([CRITIQUE.md](./CRITIQUE.md) `H-2`). 이를 해결하기 위한 패키징 파이프라인과 크기 게이트는 다음과 같다.

### 3.1 패키징 파이프라인 (INV-T1 준수)
```text
IR Bytecode → Compact Varint 직렬화
            → [rawBytecode.length > 1024 ? 동기 LZSS 압축 : 무압축]
            → Rolling XOR 암호화
            → Base64 / Base85 문자열 리터럴
```
- 브라우저 내장 `DecompressionStream`은 비동기 전용이므로 동기 함수 계약(`INV-T1`) 위반 → **사용 금지**.
- 중·대형 페이로드(> 1KB)에만 **초소형 순수 JS 동기 LZSS 디코더(~300~500B min)**를 노드별 트리셰이킹 규칙에 따라 조건부 포함한다.

### 3.2 잠정 크기 예산 (Phase 1~3 실측 후 확정)

| 지표 (min+gzip) | `fast` | `balanced` (기본) | `hardened` |
| :--- | :---: | :---: | :---: |
| **고정 메쉬 런타임 오버헤드** | ≤ 5 KB | 5 ~ 10 KB | 10 ~ 20 KB |
| **가상화 함수 1개당 팽창 배수** | ≤ 2.0× | ≤ 3.0× | ≤ 5.0× |
| **핫 루프 속도 (네이티브 `1.0×` 대비)** | ≤ 15× | 15 ~ 30× | 30 ~ 80× |

---

## 4. Phase별 전체 통과 게이트 요약

| 게이트 | 시점 | 축 ① 시맨틱 동등성 | 축 ② 성능·크기 | 축 ③ 정적 저항성 지표 |
| :--- | :--- | :--- | :--- | :--- |
| **`G-0`** | Phase 0 종료 | `vitest` 파이프라인 동작 + **`G-0` 스파이크 완료(2026-12-01)**: `oxc-parser`는 스코프/심볼 메타데이터 미제공 → `CUSTOM_SCOPE_PASS_REQUIRED`([PHASE0_SPIKE.md](./PHASE0_SPIKE.md), `N-12`) | 벤치 러너 + gzip 측정기 동작 | — |
| **`G-1`** | Phase 1 종료 | 기본 연산·루프·분기·스코프/TDZ/strict/`arguments` 기본 케이스·내부 클로저·읽기전용 외부 캡처·`try/catch` 통과 | **디스패처 스파이크(`≤ 20×`) + 비용 분해표 완료**, 목표치 확정 | 단일 시드 정상 컴파일 |
| **`G-2`** | Phase 2 종료 | 메쉬 경계 예외·재귀·`Promise.all`·네이티브 콜백 재진입·양방향 클로저 셀·`for(let)` 바인딩 통과 (**INV-C1 검증**) | Register×2 메쉬 + 트리셰이킹 + LZSS 임계치 크기 예산 통과 | 서로 다른 2시드 간 바이트코드 해밍 거리 & 노드 핸들러 비중복률 리포트 |
| **`G-2.5`** | Phase 2.5 종료 | `StackBackend` Cold Path 편입 후 전체 시맨틱 스위트 100% 통과 | Register+Stack 이종 메쉬 크기/속도 회귀 없음 | 패러다임 이질성(레지스터 vs 스택 핸들러 구조 차이) 확인 |
| **`G-3`** | Phase 3 종료 | 5개 랜덤 시드 × 슈퍼오퍼·MBA(`ADD_I32` 한정) 시맨틱 100% 통과 (`BigInt`/`-0`/`NaN` 포함) | 슈퍼오퍼로 핫 루프 속도 개선 실증 + 크기 예산 통과 | 2시드 간 AST 구조 유사도, 섀넌 엔트로피, 노출 평문 문자열 0건 + **Tier 1 회귀 코퍼스(`webcrack`/`synchrony`) 자동 복원 실패 검증**(`N-11`) |
| **`G-4`** | Phase 4 종료 | **`INV-T1 ~ T-4` 전 항목 통과** (마이크로태스크 스냅샷, `finally` 로그, 동기/비동기 예외 구분, `async/await` + `hardened` 파이버) | 3프리셋(`fast`/`balanced`/`hardened`) 전체 목표치 통과 + `perCallDecode` 비용 분해 | Decoy 비율 상한 준수 + 정상 도구(DevTools) 호환성 확인 |
| **`G-5`** | Phase 5 종료 | 대표 실전 알고리즘(SHA-256, RC4/AES, JSON 파서 등) 브라우저(Playwright/CSP strict) 검증 | Vite/Rollup 번들 통합 실측 통과 | Tier 1 회귀 코퍼스 최종 통과 + (선택) 자동 LLM 디옵퍼스케이터 평가 하네스 기준선 수립 |

> **`G-0` 통과 (2026-12-01):** `vitest`·벤치 하네스·`oxc-parser` 스파이크가 모두 동작했다. 스파이크 결과는 `CUSTOM_SCOPE_PASS_REQUIRED`이며, Phase 1 첫 작업으로 `packages/core/src/ir/scope.ts`를 추가한다. `for (let)` 반복 바인딩 캡처 회귀는 `G-2`에서 검증한다.
