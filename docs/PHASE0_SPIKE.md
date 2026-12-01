# Phase 0 (`G-0`) 스파이크 기록 — `oxc-parser` 스코프/TDZ/바인딩 분석 (`N-12`) & 기준선 측정

> 측정일: 2026-12-01  
> 환경: Node.js `v26.13.0` (x64, Windows), `pnpm v11.5.0`, `oxc-parser@0.72.3`, `esbuild@0.25.12`, `vitest@3.2.7`  
> 스크립트: [`packages/bench/src/spike-oxc-scope.ts`](../packages/bench/src/spike-oxc-scope.ts), [`packages/bench/src/measure-call-depth.ts`](../packages/bench/src/measure-call-depth.ts), [`packages/bench/src/run-baseline.ts`](../packages/bench/src/run-baseline.ts)

---

## 1. `N-12` 스파이크 결과: `oxc-parser@0.72.3` 스코프/TDZ 제공 여부

### 실측 결과
- **`ParseResult` 공개 속성**: `comments`, `errors`, `module`, `program` (4종만 노출).
- **AST `Identifier` 노드 속성**: `type`, `start`, `end`, `name`만 존재 (`scopeId`, `symbolId`, `referenceId` 등 미노출).
- **`showSemanticErrors: true` 동작**:
  - Rust 내부 `oxc_semantic`을 통해 정적 구문/시맨틱 에러(예: 중복 `let` 선언 `"Identifier 'x' has already been declared"`, 초기화 누락 `const`)를 진단 문자열로만 반환한다.
  - 런타임 TDZ 접근(`console.log(x); let x = 1;`)이나 스코프 트리·심볼 테이블·참조 그래프 자체는 JS/NAPI로 반환하지 않는다.
- **`oxc-parser`가 무료로 제공하는 기능**:
  - 초고속 ESTree 호환 AST (`preserveParens: false` 지원, ~10KB JS 첫 파싱 ~8.3ms).
  - 디렉티브(`"use strict"`, `"use vmify"`)를 `ExpressionStatement.directive` 문자열 속성으로 직접 제공.
  - `module.staticImports` / `module.staticExports` 메타데이터 기본 제공(ESM live binding 경계 판별에 즉시 활용 가능).

### 확정 결정 (Phase 1 일정 반영)
- **결론**: **`CUSTOM_SCOPE_PASS_REQUIRED`** — `oxc-parser`를 파서로 유지하되, **Phase 1 IR Lowering 직전에 자체 경량 스코프·바인딩 분석 패스(`packages/core/src/ir/scope.ts`)를 필수 구현**한다.
- **`packages/core/src/ir/scope.ts` 책임 범위**:
  1. `var` 호이스팅(함수/전역 스코프) vs `let`/`const`/블록 `function`(블록 스코프) 및 `catch` 바인딩 해소
  2. `strict` 모드 상속 (`sourceType === 'module'` 또는 `"use strict"` 디렉티브 전파)
  3. `this` / `arguments` / `new.target`의 화살표 함수 vs 일반 함수 캡처 판별 및 `usesArguments` / `isMappedArguments` 플래그 산출
  4. 클로저 캡처 변수 판별(레지스터 슬롯 vs `CELL_*` 승격, `for (let)` 캡처 여부 판별)
  5. TDZ 마킹 대상 산출(`LOAD_UNINIT` / `CHECK_TDZ` 삽입 및 선언 이후 지배 블록 생략)
  6. 외부 네이티브 변수 캡처 분류 (Phase 1 읽기 전용 검증 → Phase 2 양방향 1-슬롯 박싱)

---

## 2. 네이티브 JS `1.0×` 기준선 & V8 스택 깊이 실측

### 2.1 Phase 1 커널 3종 네이티브 기준선 (`pnpm run bench`)
| 커널 | Median (ms) | Mean (ms) | Min (ms) | p95 (ms) | 검증 체크섬 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `k-int-hash` (100k iters) | `0.310` | `0.477` | `0.295` | `1.184` | `0x4462370b` |
| `k-array-scan` (100k elems) | `0.946` | `0.945` | `0.834` | `1.092` | `0x2ed62cbc` |
| `k-branch-fsm` (50k trans) | `0.181` | `0.187` | `0.171` | `0.250` | `0xf1ef1ecc` |

- 기준 커널 3종 합산 크기 (3-way): `raw 2.30 KB` | `min 817 B` | `min+gzip(9) 476 B`

- **측정 조건**: `pnpm bench`, `runBenchmark` 기본값 `warmupRuns = 5` / `samples = 15`, Node.js `v26.13.0` (x64, Windows). 각 셀은 한 실행의 15개 샘플 통계다.
- **재실행 변동(2회)**: `k-int-hash` `0.310 → 0.255ms`, `k-array-scan` `0.946 → 0.714ms`, `k-branch-fsm` `0.181 → 0.168ms`. 체크섬과 크기는 동일했다.
- 이 값은 하네스 동작 확인용이며, Phase 1 목표치를 확정하는 기준선이 아니다. 목표치는 `G-1`에서 다회 실행 범위로 확정한다(`BENCH_GATES.md` §1).

### 2.2 V8 네이티브 재귀 깊이 실측 (`pnpm run bench:depth`)
| 패턴 | 최대 재귀 깊이 (문서 측정) | 재실행 |
| :--- | :---: | :---: |
| 단순 1-인자 재귀 | `10,417` | `10,402` |
| 3-인자 + 2-로컬 재귀 | `6,944` | `6,934` |

- `RUNTIME_CONTRACT.md` §2.2 기본값 `DEFAULT_MAX_CALL_DEPTH = 12000`은 실측 최대값(10,417)보다 높아 "네이티브에서 동작하는 코드는 가상화 후에도 동작" 원칙을 만족한다.
- **하향 마진 폐기**: 가상 스택은 힙을 사용하므로 네이티브 한계에 `×0.8`을 적용하지 않는다. 0.8을 곱하면 네이티브에서 동작하는 8,333~10,417 깊이의 코드가 가상화에서 실패해 원칙과 충돌한다.
- **힙 예산 분리**: `maxCallDepth`는 관측 재귀 깊이 상한이고, 메모리 폭주는 프레임당 바이트 × 허용 힙 예산으로 별도 제한한다. 이 예산이 네이티브 최대값보다 낮은 환경은 보장 범위 밖이다.
