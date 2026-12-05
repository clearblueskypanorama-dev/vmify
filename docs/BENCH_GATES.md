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

### 2.3 `G-1` 통과 기준 (2026-12-02, 전체 파이프라인 기준 재설정)

`≤ 20×`는 이 플랫폼에서 달성되지 않는다. 네이티브 대비 배수는 네이티브 JIT 상태에 따라 흔들리므로 **주 지표를 VM 단독 비용(`ns/op`)으로 두고 배수는 보조 지표로만 기록**한다.

- **주 지표** (VM 단독, `slots: unknown[]` = 프로덕션 모델):

  | 지표 | 기준값(5회 중앙값) | 상한 | 회귀 상한(+20%) |
  | :--- | :---: | :---: | :---: |
  | `k-int-hash` (fused) | 12.46 ns/op | 15 | 14.95 |
  | `k-array-scan` (fused) | 11.59 ns/op | 14 | 13.91 |
  | `floor-dispatch` | 8.91 ns/op | 11 | 10.69 |
  | `floor-indexed` | 9.30 ns/op | 12 | 11.16 |

- **보조 지표** (네이티브 대비, 기록용): `k-int-hash` 36.1×, `k-array-scan` 12.4×. 절대 상한 `40×`/`15×`.
- **융합 이득**: 기본 VM 대비 **≥ 1.25×**.
- **측정 프로토콜**: 구성당 **프로세스 1개**, 워밍업 8회 후 네이티브·VM 교차 21라운드. 계측 카운터 실행은 **타이밍 이후**에 수행한다. 슬롯은 `unknown[]`(일반 값), 인코딩은 고정 16비트 워드.
- **회귀 판정은 같은 세션에서 비교한다.** 네이티브 기준선이 기준값 시점과 크게 다르면(예: 2배) 기계 부하이므로 판정을 보류한다. 실제로 이 혼동으로 `try/catch`를 잘못된 원인으로 지목한 적이 있다.
- **기각된 최적화** (재시도 금지, 근거는 [PHASE1_SPIKE.md](./PHASE1_SPIKE.md) §2.2·§2.3): 타입 배열 슬롯, packed 고정 stride 디코드.
- **남은 성능 부채**: `k-int-hash`가 기준선 대비 +18.6%(10.51 → 12.46 ns/op)로 상한에 붙어 있다. 이후 클래스·spread·`arguments`·`NEW_REGEXP`까지 추가되며 단일 `switch` ISA가 **88 opcode(`0..87`, `M2.0` `MESH_JUMP` 포함)**로 커졌고, Phase 2의 **Loop-Aware 파티셔닝 + 노드별 핸들러 트리셰이킹**으로 핫 루프 노드를 소형 디스패처로 분리해 여유를 확보한다.
- **미달 시 조치**: Phase 2로 진행하지 않고 함수별 코드 생성(레지스터를 JS 지역변수로) 또는 채점 범위 재정의를 검토한다.

> **`G-1` 스파이크 측정 (2026-12-02, 일반 값 슬롯):** 구성당 프로세스 하나, 8회 중앙값. `slots: unknown[]`에서 `k-int-hash` **10.51 ns/op**, `k-array-scan` **12.00 ns/op**, `floor-dispatch` 8.00, `floor-indexed` 9.49다. 네이티브 대비로는 32.5×와 11.6×다. 타입 배열 슬롯과 packed 디코드는 측정으로 기각됐다. 기준선은 §2.3에 확정했다.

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
- **구현 파라미터 (`M2.1a`, 2026-12-03)**: `varint` 직렬화, LZSS window **4095** / match **3..18** / 8토큰 플래그, threshold **1024 B**, xorshift32 Rolling XOR(`deriveSubSeed(seed, 'pack')`), 표준 Base64. 압축 결과가 원본보다 작을 때만 채택하며, 포맷 정본은 [IR.md](./IR.md) §4.10이다.

### 3.2 크기·속도 예산 (`G-1` 속도 기준선 확정, 크기·다중 노드 수치는 `G-2` 실측 후 확정)

> **Phase 1 기준선 실측 (`P2-5`/`P2-7`, 2026-12-02, Node v26.13.0, commit `51bef94`)**: 소형 루프 1개(`mode: 'full'`, `sourceType: 'module'`) 기준 `raw 5,113 B / min+gzip 1,805 B` (프리셋 차등 전). `fast ≤ 5 KB` 예산에서 이미 ~1.8 KB를 사용하므로, `fast`는 **단일 통합 레지스터 엔진(사용 opcode 트리셰이킹)**으로 유지하고 `balanced`/`hardened`는 `(아키타입, 실제 사용 opcode)` 단위로 트리셰이킹한다([ADR-0005](./adr/0005-role-archetypes-and-chaos-canopy.md) §1).

| 지표 | `fast` | `balanced` (기본) | `hardened` |
| :--- | :---: | :---: | :---: |
| **고정 메쉬 런타임 오버헤드 (min+gzip, 잠정)** | ≤ 5 KB | 5 ~ 10 KB | 10 ~ 20 KB |
| **가상화 함수 1개당 팽창 배수 (min+gzip, 잠정)** | ≤ 2.0× | ≤ 3.0× | ≤ 5.0× |
| **단일 VM 명령 비용 (`G-1` 주 지표)** | ≤ 14~15 ns/op (트리셰이킹 시 ≤ 11 지향) | ≤ 15~20 ns/op | ≤ 30+ ns/op |
| **핫 루프 속도 (네이티브 `1.0×` 대비, 보조 지표)** | 배열 스캔 ≤ 15× / 정수 해시 ≤ 40× (`G-1` 확정) | 배열 스캔 15~25× / 정수 해시 35~50× (잠정) | 30 ~ 80×+ (잠정) |

> **`M2.1b` 크기 기준선 (2026-12-03, Node v26.13.0, `mode: 'full'`, `sourceType: 'module'`, `seed: 1`, decoder-gate 재측정 `b22f342`)**
>
> | 픽스처 | `fast` raw / min / gzip | `balanced` raw / min / gzip | `hardened` raw / min / gzip |
> | :--- | :---: | :---: | :---: |
> | empty | 1,699 / 1,058 / 638 | 4,298 / 2,784 / 1,408 | 4,298 / 2,784 / 1,408 |
> | small | 5,589 / 3,834 / 1,654 | 8,118 / 5,491 / 2,470 | 8,118 / 5,491 / 2,470 |
> | medium | 8,613 / 6,115 / 2,351 | 10,841 / 7,470 / 3,310 | 10,841 / 7,470 / 3,310 |
>
> `fast`는 literal, `balanced`/`hardened`는 packed(Base64+XOR+선택 LZSS)이다. 이 표는 `M2.1b` 시점이며 `hardened`는 아직 `balanced`와 같은 단일 노드 런타임이었다.
>
> **`M2.2` 크기 기준선 (2026-12-03, Node v26.13.0, `mode: 'full'`, `sourceType: 'module'`, `seed: 1`, 기본 `nodeCount` 3/4)**
>
> | 픽스처 | `fast` raw / min / gzip | `balanced` raw / min / gzip | `hardened` raw / min / gzip |
> | :--- | :---: | :---: | :---: |
> | empty | 1,699 / 1,058 / 638 | 4,767 / 3,038 / 1,515 | 4,767 / 3,038 / 1,515 |
> | small | 5,589 / 3,834 / 1,654 | 10,744 / 7,116 / 3,035 | 10,744 / 7,116 / 3,035 |
> | medium | 8,613 / 6,115 / 2,351 | 15,524 / 10,471 / 4,378 | 15,588 / 10,535 / 4,428 |
>
> `fast`는 M2.1b와 **바이트 단위로 동일**하다(통합 엔진·literal). `balanced`/`hardened`는 아키타입 엔진·`π_k`·`INV-C1` 데이터가 더해져 gzip이 약 1.1~1.3KB 늘었고, 상한(`≤ 10KB` / `≤ 20KB`) 안에 있다. `hardened`의 소형 픽스처 차이는 region 수가 4 미만이라 기본 `K=4`가 실제로 쓰이지 않는 경우다.

### 3.3 크기 게이트 연결 규약 (`M2.1`, `P2-7`)
- `measureCodeSize`(`gzipSync(level 9)`)를 공용 측정 경로로 연결해 실제 `obfuscate()` 산출물을 자동 검증한다.
- **고정 픽스처 4종**(① 빈 모듈 / ② 소형 함수 1개 / ③ 중형 모듈 / ④ `M2.3` worst-case)에 대해 **런타임 고정비와 프로그램 페이로드 크기를 분리 보고**하고, 프리셋별 상한 단정문을 테스트 스위트에 강제한다.
- **구현(`M2.1b`)**: `packages/bench/test/size-gate.test.ts`가 위 픽스처 × 3프리셋의 `raw/min/gzip`을 측정하고 `fast ≤ 5KB` / `balanced ≤ 10KB` / `hardened ≤ 20KB`를 단정한다. `VMIFY_SIZE_REPORT=1`로 기준선 표를 출력한다.
- **`M2.3` 크기 게이트 구현 (`P2-16`, `P2-20`, `P2-26`, 2026-12-03)**:
  - **`fast` Golden SHA-256 고정**: `empty`/`small`/`medium`의 `fast` 출력(seed 1)을 테스트에 고정했다. literal과 `packaging: 'packed'`를 모두 잠가 `CHAOS_JUMP`·`x` 필드·v3 디코더가 `fast` 경로로 유입되면 즉시 실패한다.

    | 픽스처 | literal SHA-256 | packed SHA-256 (M2.3 시점) |
    | :--- | :--- | :--- |
    | `empty` | `edfb955122699efb…aef09f` | `87f0fd40935590d9…45c173` |
    | `small` | `6524087854f955b4…04a7f8` | `4e2119de74c1742c…2913a1` |
    | `medium` | `7d96a23500688c4a…e2cadb` | `164572655e202f4f…cb5794` |

  - **Worst-Case 픽스처**: 다중 분기·다중 함수 호출로 교차 엣지를 다수 만드는 `worst`를 4번째 픽스처로 추가했다. 함수 단위 혼돈 바이트 예산(`3-hop → 1-hop → 비혼돈`, `D10`)이 상한 안에서 동작하는지 함께 측정한다.
  - **실측(min+gzip, seed 1, M2.3 시점)**:

    | 픽스처 | `fast` | `balanced` | `hardened` |
    | :--- | ---: | ---: | ---: |
    | `empty` | 638 | 1515 | 1515 |
    | `small` | 1654 | 3779 | 4124 |
    | `medium` | 2351 | 5744 | 7235 |
    | `worst` | 2112 | 5252 | 6288 |

    모든 값이 `fast ≤ 5KB` / `balanced ≤ 10KB` / `hardened ≤ 20KB` 안에 있다.

  | `M2.3` 추가 검증 항목 | 대상 프리셋 | 측정/단정 기준 | 상태 |
  | :--- | :---: | :--- | :---: |
  | `fast` Golden SHA-256 (`empty` / `small` / `medium`) | `fast` | `M2.2` 기준 출력 SHA-256과 100% 일치 | 구현 완료 |
  | `chaos-worst-case` (다수 교차 엣지 함수) | `balanced` / `hardened` | `balanced ≤ 10KB`, `hardened ≤ 20KB` (min+gzip) + 예산 축소 경로 동작 | 구현 완료 |
- **`M2.4` 크기·golden 갱신 (2026-12-03)**:
  - `fast` literal SHA-256 3종은 `M2.2`/`M2.3` 값과 **바이트 단위 동일**하다. `fast` packed는 v4 헤더(`version = 4`)와 `_u` 디코더 단계 분해로 raw SHA-256을 재고정했으며, minified SHA-256과 min+gzip 크기는 그대로다.

    | 픽스처 | packed SHA-256 (v4) |
    | :--- | :--- |
    | `empty` | `12eb2b496be72b78…e4c4c8be` |
    | `small` | `e1b05a5b2460d4fe…8fc95262` |
    | `medium` | `99093e903873e713…84ca7462` |

  - **포맷 리팩터링용 minified golden**: raw literal/packed SHA-256과 별도로 `minifyCode`(esbuild, lockfile 고정) 결과의 SHA-256을 `size-gate.test.ts`에 함께 고정한다. raw 해시는 방출 텍스트를 바이트 단위로 잠그고, minified 해시는 들여쓰기·개행만 바뀐 리팩터링에서 재고정 없이 토큰 변화만 검출한다. minified 해시는 esbuild 버전에 종속되므로 의존성 업그레이드 시 한 번 재고정한다.

  - **실측(min+gzip, seed 1, sealed `balanced`/`hardened`)**:

    | 픽스처 | `fast` | `balanced` | `hardened` |
    | :--- | ---: | ---: | ---: |
    | `empty` | 638 | 1516 | 1516 |
    | `small` | 1654 | 4408 | 4769 |
    | `medium` | 2351 | 6969 | 8459 |
    | `worst` | 2112 | 6347 | 7370 |

    모든 값이 `fast ≤ 5KB` / `balanced ≤ 10KB` / `hardened ≤ 20KB` 안에 있다. 노드 전이 방출을 단일 빌더로 합친 뒤 `balanced`/`hardened`만 수 B 변동했고, `fast` golden은 그대로다.
  - **4축 게이트**: `pool-seal.test.ts`(실링·복호·암호문 다이제스트·1비트 변조), `pool-runtime.test.ts`(지연 스폰·`fill(0)` Wipe·자기 점프·soft-cap·async/예외 pin·교차 노드 catch·runVm/standalone 패리티·`Map.prototype` 패치), `chaos-wire.test.ts`(v4 왕복·v2/v3 거부·sealed 왕복), `preset-mesh.test.ts`(literal/packed 실행), `size-gate.test.ts`(`fast` golden·상한).

- 프리셋별 기능 단위 크기 분해표(엔진·패커·`NodePool`·혼돈 수풀별 바이트)는 `M2.1`에서 실측 확정한다.

### 3.4 `M2.5` `G-2` 3축 최종 종결 게이트 (`D16`·`D17` 확정 — 구현 완료)

1. **축 ② 성능·지연 회귀 임계값**:
   - `fast`: `k-int-hash ≤ 14.95 ns/op` (`G-1` +20% 회귀 상한, 실측 확정), `k-array-scan ≤ 13.91 ns/op`.
   - **측정 하네스**: `packages/bench/src/preset-runtime.ts`가 v2 레시피로 프로그램을 만들고 `emitPresetBundle`로 방출한 JS를 프로세스 안에서 실행하며, 요청 시에만 방출하는 `counters`로 ns/op를 계산한다. CLI는 `pnpm --filter @vmify/bench bench:preset [<preset>[:<kernel>[:<seed>]]]`이며, **임계값 판정은 구성별 단일 프로세스**(`rounds=21`)에서 수행한다. 한 프로세스에서 여러 프리셋을 섞으면 슬롯 접근이 다형화되어 ns/op가 1.5~3배 부풀려진다.
   - `balanced`(`compute` 핫 노드, 100k, 단일 프로세스 1차 실측): `k-int-hash` **14.55~17.46 ns/op**, `k-array-scan` **18.27~20.25 ns/op**. 최악값 +20%로 상한을 확정한다: **`k-int-hash ≤ 21.0 ns/op`, `k-array-scan ≤ 24.5 ns/op`**. 이는 `G-1` 12.46 ns/op 대비 부채 회복이 아니라 무회귀 상한이다.
   - `synthesizeFromIR` 시드 재합성 지연: `prepareIR`을 제외하고 20개 시드로 워밍업 후 **`p50` / `p95` (ms/seed)** 를 보고한다. 1차 실측 **`p50 ≈ 1.05 ms`, `p95 ≈ 1.50 ms`** → 단독 프로세스(`bench:preset`) 상한을 **`p95 ≤ 4 ms`**로 확정한다(목표 `p50 ~1~3 ms` 충족; 병렬 `vitest` CI에서는 CPU 경합을 감안해 `p95 ≤ 50 ms`로 단정).
   - `D16` LRU 커버리지: 기본 `K=3/4 ≤ maxResidentNodes 4`에서는 퇴거가 발생하지 않는다. 기본 프리셋의 Cold 노드 비상주 보장은 **미방문 노드에 한정**되며, **`nodeCount = 8..12` 다노드 LRU 퇴거·`fill(0)` Wipe·재스폰 테스트를 CI 필수 게이트**로 고정한다(`pool-runtime.test.ts`).
2. **축 ③ 정적 저항성·결정성 (`D17`)**:
   - **구간별 2시드 해밍 거리**(`seed: 1` vs `2`, `balanced`/`hardened` 프리셋별 보고): 원시 번들 전체 비교는 헤더·런타임 구조에 지배되므로 실링 암호문 구간과 혼돈 데이터 구간으로 분해한다. `mesh/partition.ts`는 시드에 무관하므로 `(fnId, nodeIndex)`가 논리 노드와 1:1 대응한다.
     - 실링 `node.code` 암호문: `(fnId, nodeIndex)`로 대응시킨 실링 `Uint16Array` 워드끼리 직접 비트 XOR한 **전체 비트 가중 해밍 비율**(함수별 단순 평균 금지, `π_k` 역적용 미사용). 비혼돈 `node 0`은 `prevDigest = DIGEST_SEED` 고정이라 `π_0` 차이만 반영되며, 혼돈 활성 함수와 `k ≥ 1` 노드는 `prevDigest` 자체가 시드별로 분기한다. 혼돈 활성 함수는 시드별 홉 삽입으로 코드 길이가 달라질 수 있으므로 **길이가 같은 노드만 비교하고 커버리지(비교 워드/전체 쌍 최대 워드)를 함께 보고**하며, 길이가 다른 노드의 구조 변이는 `prog`/`ticket` 축에서 평가한다. 실측 **`balanced` 50.3% / `hardened` 50.0%(커버리지 100%)** → 하한 **40% 확정**.
     - 혼돈 `prog` + `ticket`: `(functionName, edgeId, hopIndex)`로 대응하고, `ticket`은 겹치는 홉의 XOR popcount 합 / 전체 비트로 집계한다. 실측 **`balanced` `ticket` 47.7%(`prog` 4/4), `hardened` `ticket` 51.2%(`prog` 8/8)** → `ticket` 하한 **30% 확정**, `prog`는 **겹치는 홉 전건 변이**를 단정한다.
   - **동일 시드 결정성**: 동일 `(code, seed)` 반복 호출 및 `prepareIR → JSON 왕복 → synthesizeFromIR` 출력의 **바이트 단위 100% 동일성** 단정.
   - **아키타입 핸들러 비중복률 & 비진입 `y` 생략률**: 아키타입 엔진별 사용 opcode 비중복률 보고 + 혼돈 활성 함수 비진입 노드(`k ≥ 1`) `y` 생략률 `100%` 단정.
   - **평문 프로퍼티 키 노출 기준선 (`D17`)**: 측정 대상을 **정적 프로퍼티 키 집합**으로 정의한다 — 소스 AST의 비계산 `MemberExpression.property` 식별자, 객체 리터럴 비계산 키, 클래스 메서드·필드 이름의 합집합과 `mode: 'full'` + `packaging: 'literal'` 출력 문자열 상수의 교집합(소스 문자열 리터럴은 제외). Phase 2 기준선을 커밋(`KEY_EXPOSURE_BASELINES`: `HOT_SOURCE` `{__vmify_hot, imul, length}`, `KEY_EXPOSURE_FIXTURE` `{__vmify_key_out, bump, constructor, stepSize, tag, value, weight}`)하고 픽스처별 **`노출 집합 ⊆ 기준선`**을 단정해 새 키 노출만 실패시킨다(`G-3` 키 블라인딩 전까지 유지).
3. **selective 스텁 크기 게이트**:
   - 기존 고정 픽스처 4종은 `mode: 'full'`이라 `buildStub`/`env` 변경을 측정하지 못한다. `"use vmify"` 타깃 1개 + 외부 캡처 4개 + `for (let)` 호출을 포함하는 **selective 픽스처**를 추가했다. 1차 실측 **raw 17,605 B / min 11,132 B / min+gzip 4,926 B** → 상한을 **min ≤ 16 KB, min+gzip ≤ 6 KB**로 확정한다. `fast` literal golden(전체 모드)은 불변이다.

### 3.5 `G-2.5` StackBackend 이종 메쉬 게이트 (`D18`~`D23` — 보류 / Deferred)

> **상태**: 보류 (Deferred, 2026-12-03) — `StackBackend` 단독 구현을 보류하고 **Phase 3(`G-3`)로 직행**함에 따라 `G-2.5` 게이트는 현재 통과 대상에서 제외한다([ADR-0006](./adr/0006-stack-backend-and-mesh-plugin.md)). 향후 스택 백엔드를 재도입할 때 아래 기준을 적용한다.

1. **시맨틱·이종성**:
   - `hardened`에서 `stack: true`로 기존 차등 코퍼스(`preset-mesh`, `emitter-parity`, `mesh-runtime`, `env-bridge`)를 재실행해 **100% 동일 결과**를 확인한다.
   - 데이터 노드와 compute/control 노드가 함께 있는 픽스처에서 **엔진 `4`(stack)와 레지스터 엔진(`0..3`)이 동시에 존재**하고, 스택 노드가 화이트리스트 스택 opcode를 최소 1개 사용해야 한다. G-2.5는 **자연 루프 밖 Cold Path 데이터 노드**만 후보로 하며, 핫 데이터 루프는 G-3 이후로 미룬다.
   - 폴백은 시드 무관·결정적이어야 하며, 픽스처별 **스택 채택 노드/전체 후보 노드**와 폴백 사유를 보고한다. 채택률 0이면 게이트 실패다.
2. **스택 불변식**:
   - 모든 스택 노드의 기본 블록 경계·비화이트리스트 op·terminator 앞에서 **높이 0**임을 정적 검증한다. 최대 깊이 `64` 초과는 폴백이다.
   - 다중 사용 슬롯 소비(`slotReads > 1`의 즉시 물질화), 중복 피연산자(`obj[obj]`, `a[a] = a`, `arr.push(arr)`), `CONST → PUSHC` 퓨전 및 보류 상수 물질화, `IN_S`의 `(obj, key)` pop 순서를 단위 테스트로 고정한다.
   - `AWAIT` 포함 노드·비동기 함수는 후보에서 제외한다. 화이트리스트 밖 데이터 op는 레지스터 형태로 혼합한다.
   - `catch` 진입·`MESH_JUMP`/`CHAOS_JUMP`/교차 `catch`/`RET`에서 스택 리셋을 단정한다. 표현식 중간 예외 후 다음 핸들러가 정상 동작해야 한다.
3. **런타임·직렬화**:
   - 신규 9종 opcode가 `IrOp` → `Assembler` → `register.ts` → 참조 `runVm`/standalone emitter까지 모두 처리되고, `emitter-parity` 커버리지 예외가 `LEN`/`LOAD_IDX`뿐인지 확인한다.
   - `π_k`가 `PUSH`/`POP` 슬롯 피연산자에 적용되고, 스택 노드의 교차 전이·`CALL` 복귀가 슬롯만 리맵하는지 확인한다.
   - sealed/packed/literal, `NodePool` LRU·Wipe·재스폰, `INV-C1` 체인에서 스택 노드가 레지스터 노드와 동일하게 동작해야 한다.
4. **크기·속도**:
   - 노드 단위 비용 모델(스택 예상 워드 수 < 레지스터)로 **노드 크기 비회귀**를 보장한다. 전역 상한은 `hardened` **min+gzip ≤ 20 KB**(기존), `balanced`/`fast` **바이트 불변**, `fast` literal golden **불변**이다.
   - `bench:preset hardened`로 스택 활성/비활성의 `k-int-hash`/`k-array-scan`을 별도 프로세스에서 측정한다. 속도 상한은 1차 실측 후 M2.5와 같은 방식으로 확정하며, 그 전에는 보고값으로 둔다.
   - 데이터 노드가 실제로 생성되는 **스택 강제 픽스처**(객체·배열 접근 위주 블록 + compute/control 노드)를 추가해 엔진 4 존재를 CI 필수로 단정한다.

### 3.6 Phase 3 (`G-3`) 다형성 메쉬 · 혼돈 수풀 v2 · AI 저항성 게이트 (`M3.0`~`M3.3`, `D24`~`D31` 설계 확정 — 구현 완료)

1. **`M3.0` 무회귀 구조화 게이트**:
   - `ChaosEngineRegistry` + 4단계 `MeshPipeline` + `MeshProfileOverride` 이관 후 기존 전체 스위트(35개 파일, 실행 테스트 922건 기준) 100% 통과, `fast` literal·packed golden SHA-256 완전 불변, 등록된 모든 혼돈 엔진에 대한 자동 `runVm`↔standalone 패리티 하네스 통과.
   - `preset: 'fast'` + `profile` 오버라이드 및 `seal: true && integrity: false` 전달 시 `RangeError` 거부, `metadata.profile` 기록 및 `synthesizeFromIR` JSON 왕복 결정성 유지.
2. **축 ① 시맨틱 & 패리티 (`M3.1`~`M3.3`)**:
   - **5개 랜덤 시드 × 전 기능 시맨틱 100% 통과**: `balanced`/`hardened`에서 엔진별 ISA 치환·키 블라인딩·`CombinatorSpine`·`InvertibleDag`·Kerckhoffs Judo 순수 연산 납치·동적 슈퍼오퍼·핸들러 MBA(`ADD_I32`/`SUB_I32`/`BIT_XOR` 한정)·fallthrough 병합 핸들러 전건 실행(`BigInt`, `-0`, `NaN`, `env-bridge`, `async/await`, `NodePool` LRU Wipe 포함).
   - **구조적 전단사 & 우회 불가 증명**: `InvertibleDag` Atom별 구조적 전단사 증명(2-adic T-함수는 **비트 단위 삼각 역산(최대 32스텝)**으로 검증하고 5-스텝 Newton은 프로토타입 증명 시에만 허용) + 경계값·10,000-벡터 양방향 왕복(`inv(fwd(x))===x && fwd(inv(y))===y`) + `CombinatorSpine` 정적 스텝 상한 + Kerckhoffs Judo 경계에서 **혼돈 홉을 우회하고 슬롯 배치(`π_A → π_B`)·점프 타깃만 복구해도 비즈니스 출력 자체가 틀어짐**을 테스트로 증명.
   - **납치 2-pass 재어셈블 결정성 (`M3.2c`)**: `HijackedEdgeOp` 확정 함수만 pass B에서 `IRPass`/`NodePass`를 **원본 블록 id + op index** 기준으로 재실행하고, pass A의 `edgeKey → 엔진` 강제 배정(`forcedEdgeEngines`)으로 동일 사이트·`CHAOS_JUMP` 타깃·`π_k`를 재현한다. 동일 seed 반복 시 pass A/B 선택과 최종 바이트가 100% 동일하고, 재계획 실패 시 pass A 결과로 원자적 폴백함을 단정한다(어셈블된 `node.code` 사후 절단 금지). hot block·`try` 범위 후보는 0건이어야 한다.
   - **엔진 3·4 프로토타입 게이트 (`M3.2a`/`M3.2b`)**: `CombinatorSpine`은 세 `SlotFile` 종류에서 레이아웃·`out32`를 재현하고 `MAX_REDUCTION_STEPS`를 넘지 않으며 힙 할당 `0`건이어야 한다. `InvertibleDag`는 Atom별 구조적 전단사 + 경계값·10,000-벡터 양방향 왕복 + T-함수 비트 단위 삼각 역산(≤32스텝)을 통과해야 한다.
   - **`chaosPlans` 패리티 (`M3.2b`)**: `EmitRuntimeOptions.chaosPlans`로 주입한 `DagPlan`과 `VmRunOptions.chaosPlans`가 동일 엣지에서 같은 `out32`/슬롯을 내며, 와이어 v5에는 플랜 필드가 추가되지 않아야 한다.
   - **동적 슈퍼오퍼 계약 (`M3.3a`)**: id `128..135`가 엔진별 `enc`/`dec` 256-엔트리 엄격 전단사에 포함되어 치환되는지, 단일 사용 중간 레지스터가 핸들러 로컬 임시 변수(`_tN`)로 접히고 후행 `MOV`가 직전 생성 스텝으로 병합되는지, `VmProgram.superops`/`VmRunOptions.superops`/packed 런타임이 같은 결과를 내는지, 동일 seed의 ON/OFF가 시맨틱 100% 동일한지, `instructionSize`/`validateProgram`/`relocateCode`/`permuteCode`/`analyzeProgram`이 테이블을 인지하는지 단정한다. 정적 슈퍼오퍼(`ROTL`/`XOR_USHR`/`ADD_JMP`)·납치 후보와 사이트가 겹치면 0건이어야 하고, pass B 재기준화 실패 시 pass A 결과로 폴백해야 한다.
   - **핸들러 MBA·병합 핸들러 (`M3.3b`)**: `ADD_I32`/`SUB_I32`/`BIT_XOR` MBA의 **모든 비정규 변형**이 경계값 + 비-Int32 강제 변환(`NaN`/`undefined`/`1.6`/`"10"`/`BigInt`/부수효과 `valueOf`) + 1,000쌍에서 네이티브와 100% 일치하고 `runVm` 정규 시맨틱이 불변이어야 한다. 병합 핸들러(`W,R,R`/`W,R`/`W,C`/`W`)는 실제 `hardened` 방출 JS에서 fallthrough 공유 블록을 생성하며 병합된 `ADD_I32`/`SUB_I32`/`BIT_XOR`에도 MBA를 보존하고, `enc` 엄격 전단사·`dec` 모호성 `0`을 유지하며, 플래그 OFF 경로는 기존 방출 바이트와 동일해야 한다.
   - **와이어 v5**: `version = 5` 왕복(참조 디코더 + standalone `_u`, `TAG_BLINDED_STRING = 8`(UTF-16)·`TAG_BLINDED_STRING_WTF8 = 9` 포함) 및 구버전(`v4` 이하) `RangeError` 거부. `fast` literal golden은 완전 불변이며, `fast` packed golden은 `M2.4` 선례와 동일하게 `M3.1`에서 1바이트 헤더(`4 → 5`)·`_u` 버전 검사(`!== 5`) 변경분만 반영해 1회 재고정한다(`0 B` 증가).
3. **축 ② 성능·크기 (Standalone JS 벤치 경로 신설)**:
   - **인프로세스·Standalone 측정 경로**: `measurePresetVm`은 emitted v2 번들을 프로세스 안에서 실행하고 opt-in `counters`로 명령 수를 센다. `measureStandalonePreset`은 같은 번들(`packaging: 'literal'`)을 단독 프로세스(`rounds=21`)에서 실행하고, 참조 체크섬·명령 수는 별도 counters 번들에서 얻는다. 두 경로 모두 `runVm`을 쓰지 않는다.
   - **핫 루프 속도 회복 실증 (`M3.3`)**: `measureStandalonePreset`/`measureStandalonePair`의 `balanced`에서 동적 슈퍼오퍼 ON이 OFF 대비 실행 명령 수를 **≥10% 감소**시키고 `balanced`/`hardened` standalone 체크섬이 인프로세스 VM과 일치함을 CI에서 단정한다. 벽시계 개선 폭(인터리브 중앙값)은 커밋되는 `reports/m33-gates.json` 리포트로 판정하며(실측: `k-int-hash` 명령 수 `-16.7%`·벽시계 `+5.1%`(`1.051x`), `k-array-scan` 벽시계 `+14.1%`(`1.141x`), `balanced` `12.59`/`8.58 ns/op`), `M3.1` 엔진별 ISA 치환·키 블라인딩(노드 스폰 시 1회 디코드)의 핫 루프 추가 비용이 `0 ns/op`(무회귀)임을 확인한다. 호스트 JIT·스케줄러 노이즈 때문에 벽시계 하드 게이트는 CI에서 제외한다.
   - **크기 예산**: `fast` literal golden **완전 불변**, `balanced` 4픽스처 **min+gzip ≤ 12 KB**(목표 `≤ 10 KB`, `M3.1`~`M3.3` 1차 실측으로 확정), `hardened` 4픽스처 **min+gzip ≤ 20 KB**, selective 스텁 **min+gzip ≤ 8 KB**·**minified ≤ 18 KB** (`V2-6b` v2 기준 재고정).
4. **축 ③ 정적 저항성 & Tier 1 역난독화 (`D31`)**:
   - **평문 문자열·정적 프로퍼티 키 노출 0건 (`M3.1`)**: `mode: 'full'`(`HOT_SOURCE`, `KEY_EXPOSURE_FIXTURE`)의 `exposed`가 `literal`/`packed` 모두 **`[]`(0건)**, `mode: 'selective'`는 네이티브 호스트 코드·`buildEnv` 스텁 식별자를 제외한 VM 런타임·상수 풀 내부 노출 `0건`임을 `vitest` CI에서 단정.
   - **2시드 방출 JS AST 구조 유사도 (정확한 정의)**: `seed: 1` vs `2`의 `hardened` 방출 JS를 `oxc-parser`로 파싱해 **3-노드 구조 슁글 `(parent.type, node.type, opOrCaseTag)` 멀티셋의 가중 Jaccard 유사도**(`|A ∩ B| / |A ∪ B|`)를 전체 및 디스패처 구간별로 산출한다. 실측(전체 `0.9402`, 디스패처 `0.9131`)을 기준으로 상한을 전체 `≤0.96`, 디스패처 `≤0.94`로 고정하고 CI에서 단정한다.
   - **Packed 섀넌 엔트로피 (정확한 정의)**: base64 인코딩 이전 바이너리 페이로드 바이트에 대한 바이트 섀넌 엔트로피 $H = -\sum_{b=0}^{255} p_b \log_2 p_b$ (최대 `8.0 bits/byte`, 페이로드 `≥ 1 KB` 픽스처 기준 목표 `H ≥ 7.0`).
   - **Tier 1 자동 역난독화 회귀 코퍼스 (`N-11`, `packages/bench` 격리 스크립트)**: `webcrack`을 `packages/bench`의 격리 devDependency·별도 스크립트(`bench:deobf`)로 구성해 `@vmify/core` 빌드/CI를 가볍게 유지하고, `M3.3` 종결 시점에 실행한 원본 비즈니스 로직·문자열·제어 흐름 자동 복원 실패 리포트(`reports/m33-deobf.json`)만 커밋한다(CI 게이트 제외). `synchrony`는 npm 배포판이 무관한 패키지라 제외한다.

### 3.7 Phase 4 (`G-4`) 비동기 호핑 · 동기 파이버 · Opt-in 하드닝 게이트 (`M4.0`~`M4.6` 구현 완료)

1. **`INV-T1~T4` 시맨틱 (CI 필수, `M4.1` 구현 완료)**:
   - **T1 동기 큐 삽입 0건**: 동기 함수 실행 중 `queueMicrotask`/`Promise.resolve().then`/`MessageChannel` 삽입 `0`, 동기 `throw`는 동기 예외로 전파. 네이티브 API fire-and-forget은 완료를 기다리지 않는다.
   - **T2 `finally` 로그**: mesh 경계·`MESH_JUMP`/`CHAOS_JUMP`·교차 `catch`를 지나도 `finally` 실행 횟수·순서·`return`/`throw` 우선순위가 native와 100% 동일하다.
   - **T3 첫 `await` 경계**: async 함수의 동기 프렐류드가 동기로 실행되고, 첫 `await` 이전 hop은 `allowPreludeHop` opt-in 없이는 0건이다. `hardened` 기본 hop은 호출당 예산 내에서만 실행되며 `runVm`과 standalone이 같은 순서를 낸다(`async-hop.test.ts`, `M4.2` 구현 완료).
   - **T4 재진입**: `Array.prototype.map`/`sort`/`Promise.all`/재귀/동시 async 호출에서 실행 상태 간섭이 0건이다. native/`runVm`/mesh `runVm`/standalone 4자 비교(`async-contract.test.ts`)를 사용한다.
2. **3프리셋 시맨틱·성능 (CI 결정론)**:
   - `fast`/`balanced`/`hardened` × `async/await` + 파이버 + 호핑 + `perCallDecode` 대표 코퍼스가 standalone 체크섬과 `runVm` 체크섬에서 일치한다.
   - 기능 OFF 경로는 G-3 기준선과 동일한 명령 수·크기여야 하며, ON 경로는 프리셋별 예산(`fast` literal golden 불변, `balanced ≤ 12 KB`, `hardened ≤ 20 KB`)을 넘지 않는다.
   - 벽시계는 `reports/m4-gates.json`(3프리셋 `ns/op`, fiber·hopping ON/OFF, 호출당 hop 수)으로만 판정하고 CI 하드 게이트에서는 제외한다(G-3 `A안`).
3. **`perCallDecode` 비용 분해 (`M4.4`)**:
   - `reports/m4-percall.json`에 baseline 대비 `ns/op`, 호출당 디코드 수, 호출당 할당 바이트를 기록한다(M4.6 구현 완료).
   - 계측은 `VmRunOptions.perCallStats`(standalone `perCallStats()`)의 `calls`/`decodes`/`bytes`/`refCount`/`activeLuts`/`wipes`로 수행한다. 실행 종료 후 `refCount === 0`·`activeLuts === 0`이어야 한다.
   - `perCallDecode`는 opt-in 전용이며 `hardened` 기본 경로의 크기·속도에 영향을 주지 않아야 한다. 기본 OFF 방출은 `M3.1` 1회 디코드·바이트 불변이어야 한다.
4. **Decoy 비율·도구 호환성 (`M4.3`/`M4.5`)**:
   - 호출당 실행 step 기준 `hardened ≤ 0.35`, opt-in `balanced ≤ 0.15`, `fast = 0`. Decoy는 business 슬롯을 읽지 않고 출력·부작용이 0건이어야 한다.
   - `M4.3` 계측은 `VmRunOptions.onFiberSlice`(슬라이스별 `business`/`maintenance`/`decoy` step)와 standalone fiber 통계 접근자로 수행한다. `hardened` fiber ON/OFF와 호출당 슬라이스 수·회계를 `reports/m4-gates.json`에 기록하고, 핫 루프 커널은 노드 내부 슬라이스 0건(진입/이탈 경계 포함 최대 2건)이어야 한다.
   - `passive` 기본 방출 코드에는 `debugger`·무한 루프·강제 크래시가 0건이며, DevTools/Profiler/Coverage에서 실행이 중단되지 않아야 한다. `aggressiveTrap`/`degradeOnTamper`는 명시 opt-in에서만 등장하고 상호 배타다.
5. **CSP·Lv.2 (`M4.5`)**:
   - `runtimeSynthesis: false`(기본) 방출 코드에 `eval`/`new Function`/문자열 `setTimeout`/동적 `import()`가 0건이어야 한다.
   - Lv.2 opt-in은 세션/에폭당 1회만 조립하고, M4.5 범위는 MBA 대상 산술 핸들러 3종(`ADD_I32`/`SUB_I32`/`BIT_XOR`)이다. 차단된 타깃 환경에서 inline 식 static 폴백 및 런타임 진단 상태(`synthesisMode: 'synthesized' | 'fallback-static'`)를 기록한다. 디스패처 전체 합성은 후속 과제다.
   - `tamperResponse` 게이트: `passive`/`degrade` 방출 코드에 `debugger` 0건, `trap`에만 `debugger` 존재. `passive`는 불일치 시 통제된 `RangeError`, `degrade`는 조용한 진행을 검증한다.
6. **무회귀**: `fast` literal golden SHA-256 불변, 기존 `balanced`/`hardened` G-3 지표(AST 유사도·엔트로피·명령 수) 무회귀.

**`G-4` 결과 (2026-12-04, seed 1, Node `v26.13.0`)**: `reports/m4-gates.json`·`reports/m4-percall.json` 커밋. 3프리셋 모두 `INV-T1~T4`·standalone 체크섬 패리티·크기 캡·CSP/tamper 정적 게이트를 통과했고, `hardened` worst min+gzip은 `10,473 B`(캡 `20,480 B`), fiber decoy share는 `0.253`(캡 `0.35`), `balanced` opt-in은 `0.127`(캡 `0.15`)이다. `perCallDecode` 종료 상태는 `refCount 0`·`activeLuts 0`이다. 상세 수치는 [ADR-0008 `G-4` 측정 결과](./adr/0008-phase4-async-fiber-and-opt-in-hardening.md#g-4-측정-결과-m46-2026-12-04-node-v26130-seed-1)와 리포트를 따르며, `pnpm --filter @vmify/bench run bench:m4`로 재생성한다.

### 3.8 `V2-8g` AI Red-Team 게이트 (`G-RT`, 구현 완료)

`packages/bench/src/redteam/`가 라이선스 검증기·커스텀 해시·상태 머신·분기 FSM 4종을 `hardened`/`mode: 'full'`로 빌드한다. 재생성은 `pnpm --filter @vmify/bench run bench:redteam` → `reports/v2-8g-redteam.json`, 게이트는 `packages/bench/test/redteam-gate.test.ts`다.

| 지표 | 하한 | seed 1 측정 |
| :--- | :--- | :--- |
| 정적 디스어셈블 실패율 | 전체 ≥ 50%, 타깃별 ≥ 40% | `62.5%` |
| 동적 슬롯-평문 불일치율 | 4종 모두 > 0, 이벤트 정렬 | `0.085%` (4/4 `aligned`) |
| packed 1바이트 무오류 오답률 | — (전송 계층 관측) | `2.7%` |
| 상수 1바이트 무오류 오답률 | 전체 ≥ 40% | `53.1%` |
| `G-4` 예산 | `hardened min+gzip ≤ 20,480 B`, `ns/op ≤ 30` | 최악 `12,533 B` |

동적 지표는 `RuntimeHooks.wrapSlotAccess`로 hot-tier 물리 슬롯만 관측하며, 콜드 디코이는 §3.7의 `decoy share`가 담당한다. packed 변조는 대부분 LZSS/base64 디코드에서 거부되므로, `degrade`의 조용한 오답은 literal 상수 풀 변조로 측정한다.

---

## 4. Phase별 전체 통과 게이트 요약

| 게이트 | 시점 | 축 ① 시맨틱 동등성 | 축 ② 성능·크기 | 축 ③ 정적 저항성 지표 |
| :--- | :--- | :--- | :--- | :--- |
| **`G-0`** | Phase 0 종료 | `vitest` 파이프라인 동작 + **`G-0` 스파이크 완료(2026-12-01)**: `oxc-parser`는 스코프/심볼 메타데이터 미제공 → `CUSTOM_SCOPE_PASS_REQUIRED`([PHASE0_SPIKE.md](./PHASE0_SPIKE.md), `N-12`) | 벤치 러너 + gzip 측정기 동작 | — |
| **`G-1`** | Phase 1 종료 | 기본 연산·루프·분기·스코프/TDZ/strict/`arguments` 기본 케이스·내부 클로저·읽기전용 외부 캡처·`try/catch` 통과 | **디스패처 스파이크 + 비용 분해표 완료**, §2.3 절대·회귀 상한 통과 | 단일 시드 정상 컴파일 |
| **`G-2`** | Phase 2 종료 | **`M2.0` 선행(2노드 메쉬 + 교차 JMP/예외/`finally`/`await` 코퍼스)** 포함, 메쉬 경계 예외·재귀·`Promise.all`·네이티브 콜백 재진입·양방향 `env` 클로저(`const`/`import`/strict `arguments`/`function-name`/`class` 내부 이름 `TypeError`, 외부 `arguments`/`this` 값 전달, 외부 TDZ/`typeof`, 인플레이스 `for(let)`, 예약어·`__vmify_run` 섀도잉 회피)·`for(let)` 바인딩 통과 (**`INV-C1` + `NodePool` `pins===0` LRU Wipe(`nodeCount=8..12` CI 포함, 기본 설정은 미방문 노드 보장) + 혼돈 우회 오동작 증명 + `PreparedModule` schema v2 JSON 왕복 바이트 동일성**) | 프리셋 유도 아키타입 + 기본 `K`(`3`/`4`) + `nodeCount` 상한(`D16`) + 혼돈 수풀 v1 + LZSS 임계치 + **고정 픽스처 4종 + selective 스텁 크기 게이트 통과** + **프리셋 벤치 하네스(`bench:preset`) + `balanced` 무회귀 상한(`k-int-hash ≤ 21.0 ns/op`, `k-array-scan ≤ 24.5 ns/op`)** + **`synthesizeFromIR` `p50`/`p95` (`p95 ≤ 4 ms`)** | 구간별 2시드 해밍 거리(`(fnId, nodeIndex)` 실링 `node.code` ≥ 40%, 혼돈 `prog`/`ticket` 30%, `prog` 변이 100%), 동일 시드 결정성, 아키타입 핸들러 비중복률, 비진입 `y` 생략률 100%, **평문 프로퍼티 키 비회귀 스냅샷(`D17`, 블라인딩 구현은 `G-3`)** |
| **`G-2.5`** *(보류)* | ~~Phase 2.5~~ *(Deferred)* | `StackBackend` 단독 구현 보류([ADR-0006](./adr/0006-stack-backend-and-mesh-plugin.md)) — `D18` 노드 리라이트 배선만 `G-3` 기반으로 흡수하고 `Phase 3`로 직행 | — | — |
| **`G-3`** | Phase 3 종료 (`M3.0`~`M3.3`) | 5개 랜덤 시드 × `ChaosEngineRegistry`(`CombinatorSpine`·`InvertibleDag`·Kerckhoffs Judo 순수 연산 납치)·동적 슈퍼오퍼·핸들러 MBA(`ADD_I32`/`SUB_I32`/`BIT_XOR` 한정)·병합 핸들러·와이어 v5 시맨틱 100% 통과 (`BigInt`/`-0`/`NaN`/env-bridge 포함) + 혼돈 우회 시 비즈니스 출력 훼손 증명 | 동적 슈퍼오퍼로 핫 루프 명령 수 ≥10% 감소 + standalone 체크섬 패리티 + `fast` golden 불변 + `balanced ≤ 12 KB`(목표 10 KB) / `hardened ≤ 20 KB` | 평문 문자열·정적 프로퍼티 키 노출 **0건**(`[]`), 2시드 방출 JS AST 구조 유사도 상한, 섀넌 엔트로피 + **`packages/bench` 격리 Tier 1 회귀 코퍼스(`webcrack`) 자동 복원 실패 검증**(`N-11`) |
| **`G-4`** | Phase 4 종료 (`M4.0`~`M4.6`, 구현 완료) | **`INV-T1~T4` 전 항목 통과**: 동기 큐 삽입 0·`finally` 로그·동기/비동기 예외 구분·콜백 재진입을 native/`runVm`/standalone 3자 비교. 3프리셋 × `async/await`+파이버+호핑+`perCallDecode` 체크섬 패리티 | 3프리셋 명령 수·크기 예산 통과(`hardened` worst `10,473 B`) + 기능 OFF 경로 G-3 무회귀 + 벽시계는 `reports/m4-gates.json`, `perCallDecode` 비용은 `reports/m4-percall.json` | Decoy 비율 상한(`hardened` `0.253 ≤ 0.35`/opt-in `balanced` `0.127 ≤ 0.15`) + `passive` DevTools 호환성(`debugger` 0) + Lv.2 CSP 제외·런타임 `fallback-static` |
| **`G-RT`** | `V2-8g` 종료 (`V2-8a`~`g` 구현 완료) | 4종 Red-Team 타깃 `hardened` 실행 결과가 oracle과 100% 일치 | 정적 실패율 ≥ 50%, 동적 불일치 4/4 > 0, 상수 변조 오답률 ≥ 40%, `hardened` 크기·`ns/op` 예산 통과 | `reports/v2-8g-redteam.json` 고정, `redteam-gate.test.ts` |
| **`G-5`** | Phase 5 종료 | 대표 실전 알고리즘(SHA-256, RC4/AES, JSON 파서 등) 브라우저(Playwright/CSP strict) 검증 | Vite/Rollup 번들 통합 실측 통과 | Tier 1 회귀 코퍼스 최종 통과 + (선택) 자동 LLM 디옵퍼스케이터 평가 하네스 기준선 수립 |

> **`G-0` 통과 (2026-12-01):** `vitest`·벤치 하네스·`oxc-parser` 스파이크가 모두 동작했다. 스파이크 결과는 `CUSTOM_SCOPE_PASS_REQUIRED`이며, Phase 1 첫 작업으로 `packages/core/src/ir/scope.ts`를 추가한다. `for (let)` 반복 바인딩 캡처 회귀는 `G-2`에서 검증한다.
