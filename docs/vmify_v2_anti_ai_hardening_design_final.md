# vmify v2 Anti-AI Hardening 설계 정본 (Final)

* **작성일**: 2026-12-05
* **기준 코드베이스**: `vmify` v2, `V2-8a`~`V2-8g` 완료 상태 (`V2-9` 보류)
* **문서 성격**: 초기 설계 핸드오프에서 논의된 내용 중 **최종 확정된 설계만** 모은 단일 정본. 충돌하는 과거 문구는 이 문서를 우선한다.
* **범위**: `V2-8a`~`V2-8g` 완료 기록, `V2-9` 보류(Deferred). 구현 상태는 각 절의 **Status**로 구분한다.

---

## 0. 상태 요약

| 마일스톤 | 내용 | 상태 |
| :--- | :--- | :--- |
| `V2-8a-1` | 0-Intrinsic 보안 코어 기반 (`_im`, b64, IEEE-754, 평면 NodePool, TDZ `{}`, env 브릿지) | 완료 `4628b60` |
| `V2-8a-2` | 문자 팔레트 `_A`, `_bs`/`_ck` 팔레트 디코드, 시맨틱 캡처 | 완료 `a684ea4` |
| `V2-8a-3` | 디스패처 토폴로지 4종, 콜드 엔진 시드 선택, `roleBlindMixing` | 완료 `ef188f1` |
| `V2-8b-1` | 엔진 독립 오퍼랜드 순열 | 완료 `d954027` |
| `V2-8b-2` | 콜드 의미론적 슈퍼오퍼 `136..143` | 완료 `8a1ea2f` |
| `V2-8b-3a` | 온도 기반 파티셔닝 + 다중 핫 엔진 + 카모플라주 스필오버 | 완료 `e7409ed` |
| `V2-8b-3b` | `_d0.._d{N-1}` 노드 슬라이스 디스패처 + 적응형 엔진 풀 | 완료 `677754a` |
| `V2-8c` | 비분리형 카오스 2-레인 + Rolling Fetch + Silent Poisoning | c-1·c-2·c-3 완료 |
| `V2-8d` | 도메인 인코딩 핫 루프 (Load-Bearing Canopy) | d-1·d-2·d-3 완료 |
| `V2-8e` | 2계층 상태 가역형 파이버 디코이 | 완료 |
| `V2-8f` | `features/*` 수직 플러그인화 | f-1~f-6 완료 |
| `V2-8g` | AI Red-Team 벤치마크 하네스 | 완료 (`reports/v2-8g-redteam.json`) |
| `V2-9` | 이종 ISA(`StackArch`/`SubleqArch`), `NODE_FLAG_ARCH` | 보류 (Deferred) |

---

## 1. 목표와 비목표

### 1.1 목표

1. **고속 코어의 정적 지문 제거**: `compute` 엔진에 핵심 산술이 고립되는 구조를 없애고, 실행 빈도만으로 hot/cold를 나눈 뒤 역할 무관 혼합을 적용한다.
2. **단일 카오스 후킹 지점 제거**: `_ch` 하나의 반환값을 로깅해 수풀을 우회하는 공격을 막기 위해, 라우팅과 디코드 키를 2-레인으로 결합한다.
3. **핫 루프의 의미 자체를 숨김**: 핫 루프 외곽에서 정수 슬롯을 아핀/XOR 도메인으로 인코딩하고, 루프 내부는 추가 명령 없이 변환 도메인 위에서 실행한다.
4. **변조 시 조용한 오염**: 명시적 비교문 없이 라이브 해시를 `dk_0`·`perCall`·초기 리스에 결합해, 1비트 변조가 예외가 아닌 결정론적 오동작으로 이어지게 한다.
5. **로드 이전 내장 API 선점 방어**: 보안 코어는 `Math.imul`, `String.fromCharCode`, `DataView`, `Map`, `Set`, `Array.prototype` 메서드에 의존하지 않는다.

### 1.2 비목표 / 명시적 제외

* 이종 ISA(`StackArch`, `SubleqArch`)는 `V2-9`로 보류(Deferred)한다. `RegisterArch` 단일 코어를 유지한다.
* 클라이언트 번들에 대한 완전한 암호학적 비밀성은 목표가 아니다. `H_full`은 원본 번들에서 누구나 계산할 수 있고, `fn.rk`도 비밀이 아니다. 방어 목표는 **정적 분석·동적 트레이싱·1비트 패치의 비용 상승**이다.
* 실행 중 메모리 변조(live memory tampering)는 위협 모델 밖이다. 변조는 로드 이전 번들/와이어 패치를 가정한다.
* 단일 핫 노드·무카오스 함수는 Silent Poisoning 범위에서 제외한다(§7.9).

---

## 2. 3대 진화 축과 7대 방어 메커니즘

| 축 | 기존 | 최종 |
| :--- | :--- | :--- |
| 축 1 | 역할 전문화(`compute`/`data`/`control`/`async`) | **온도 기반 + 역할 무관 혼합**: `loopDepth >= 1`/Tarjan SCC만 hot 경계로 사용, 다중 핫 엔진 분산, 콜드 무작위 혼합, 핫 엔진 카모플라주 |
| 축 2 | 독립 카오스 수풀 | **하중 지지형 수풀**: 핫 루프 진입/탈출 카오스 엣지에서 정수 슬롯을 아핀/XOR 도메인으로 인코딩·디코딩 |
| 축 3 | `_ch` 단일 병목 | **비분리형 수풀**: 2-레인 `(outRoute32, outKey32)` + Rolling Fetch + Silent Poisoning + 가역 디코이 |

7대 메커니즘:

1. 0-Intrinsic 보안 코어 + 시맨틱 계층 `uncurryThis` 캡처
2. 시드 기반 심볼 셔플 + 이종 디스패처 토폴로지 + 카오스 아암 분산
3. 비분리형 카오스 2-레인 + 경로 누적 `pathHash` + Rolling Fetch
4. Silent Poisoning (비교문 없는 키 결합)
5. 콜드 의미론적 슈퍼오퍼 + 오퍼랜드 순열
6. 2계층 상태 가역형 파이버 디코이
7. 도메인 인코딩 핫 루프

---

## 3. 7-Stage 파이프라인 순서

```text
[Stage 0] Frontend Lowering + IR Liveness/Def-Use
    │  ModuleIR + liveIn/liveOut + 루프 슬롯 도메인 적격성
    ▼
[Stage 1] Thermal & Role-Blind Graph Partition
    │  Tarjan SCC/loopDepth로 hot 리전 분리, 다중 엔진 분산,
    │  slotLayout(π_k), quiescentSlots, DomainCodecSpec 부착
    ▼
[Stage 2] Unified Peephole & Register Assembly
    │  정적 퓨전 7종 + 핫 Int32 슈퍼오퍼 128..135
    │  + 콜드 의미론적 슈퍼오퍼 136..143
    │  논리 바이트코드 + π_k + 핸들러/quiescent 물리 치환
    ▼
[Stage 3] Entangled Chaos Canopy & Convergent PathHash
    │  dk/node key/R_k, CHAOS_JUMP 2-레인 티켓,
    │  DomainCodecSpec 엣지 테일, validateRegisterProgram 1회
    ▼
[Stage 4] Physical ISA Remap, Operand Permute & Rolling Fetch
    │  엔진별 256 오피코드 치환 + 엔진 독립 오퍼랜드 순열
    │  콜드 노드 opcode word rolling mask
    ▼
[Stage 5] Silent Poisoning Sealing & Packing
    │  K/H_ch/H_full, fn.rk/fn.eh, INV-C1 라이브 체인,
    │  Wire v6 (팔레트/레코드/롤링/휴면/루트키)
    ▼
[Stage 6] Hygienic JsAst Synthesis
       시드 SymbolArena, 0-Intrinsic, 이종 디스패처, 카오스 아암 분산,
       readSlot/writeSlot, 2계층 디코이, _fl(f) 배리어
```

**순서 불변식**

* `validateProgram`은 논리 opcode 단계에서 1회 실행한다. 이후 스캐너는 물리 opcode를 가정한다.
* `resolveMeshTargets`, chaos 패치, catch 오프셋 픽스업은 **오퍼랜드 재배치 이전**에 끝난다.
* `sealProgramNodes`는 Stage 4 이후에 실행하며, 시그니처는 바꾸지 않는다.
* `H_full`은 Stage 5에서 계산하고, `fn.rk`/`fn.eh`는 해시 입력에서 제외한다.

---

## 4. V2-8a 완료 기록

### 4.1 `a-1` (`4628b60`): 0-Intrinsic 코어 기반

* `_im` 16비트 분할 곱셈 헬퍼(`HELPER_IMUL32`) 추가. FNV/fiber의 `Math.imul` 제거.
* base64 디코더를 문자맵 + 인덱스 루프로 전환. `String.fromCharCode` 없이 `_A[idx]` 팔레트 복원.
* `unpack.ts`: `Uint8Array.from` 수동 복사, `DataView.getFloat64` → 순수 IEEE-754 Float64 재조립.
* `NodePool`: `Map` → 평면 병렬 배열 LRU. TDZ `{}`. env 브릿지 클로저 쌍.
* `zeroIntrinsicCore`/`captureIntrinsics` 프로필, `captureMethod`(uncurryThis), hardened `map-queue` 제외.

### 4.2 `a-2` (`a684ea4`): 문자열 팔레트 + 시맨틱 캡처

* `pack/blind.ts`에 `StringPalette`/`createStringPalette`/`maskedPaletteStringBytes`.
* linked `_bs`/`_ck`가 UTF-16 팔레트 인덱스로 복원(literal hardened).
* `queueMicrotask`/`Promise`/`BigInt`/`RegExp` 부팅 시 1회 캡처.
* base64 padding 버그(`'='` vs `61`) 수정.

### 4.3 `a-3` (`ef188f1`): 디스패처 토폴로지

* `arch/register/dispatcher.ts`: `flat-switch`, `binary-if-tree`, `two-level-switch`, `next-table-hybrid`.
* cold 엔진만 시드 기반 선택. engine 0과 `fast`는 flat 유지.
* `roleBlindMixing`: hardened 비-핫 노드 엔진을 1..3으로 셔플.
* `dispatcher.test.ts`: 4종 토폴로지 실행 + 시드별 형태 변화.
* 두 단계 fall-through와 binary multi-test 분할 버그 수정.

### 4.4 검증 기록

* a-1: 핵심 8파일 **142**, 영향 7파일 **440**, bench **21**.
* a-2: 7파일 **93**, 5파일 **422**, bench **11**.
* a-3: 9파일 **149**, 7파일 **440**, bench 6파일 **21**.
* `pnpm rebuild`, `pnpm typecheck` 통과. fast packed 골든 유지.

---

## 5. 최종 프로필 (`MeshProfile`)

`balanced`는 b~d 구간에서 **바이트 동결**한다. 아래 표의 `balanced` 값은 동결 기본값이며, v2 문서의 공격적 값은 **명시적 `MeshProfileOverride` opt-in**으로만 켠다. `V2-8e` 최종 게이트에서 기본값 승격을 재평가한다.

| 필드 | `fast` | `balanced` | `hardened` | 비고 |
| :--- | :---: | :---: | :---: | :--- |
| `engines` | false | true | true | |
| `pi` | false | true | true | 슬롯 순열 |
| `integrity` | false | true | true | `degrade`에서는 `nd.d` 대신 `fn.rk` |
| `seal` | false | true | true | `K` 기반 code-only sealing |
| `zeroIntrinsicCore` | false | false | true | hardened 보안 코어 |
| `captureIntrinsics` | false | true | true | Tier B는 0-Intrinsic 코어에서만 활성 |
| `dispatcherTopology` | `flat` | `flat` | `polymorphic` | balanced 동결 |
| `roleBlindMixing` | false | false | true | balanced override만 허용 |
| `isaPermutation` | false | true | true | |
| `keyBlinding` | false | true | true | |
| `keyBlindingMode` | `utf16` | `utf16` | `utf16` | |
| `chaos.enabled` | false | true | true | |
| `chaos.maxHops` | 1 | 1 | 3 | |
| `chaos.boundaryEntanglement` | false | false | true | hardened 게이트 유지 |
| `chaos.engines` | `[]` | balanced 풀 | hardened 풀 | hardened는 `map-queue` 제외 |
| `dynamicSuperops` | false | true | true | `128..135` |
| `coldSuperops` | false | false | true | `136..143` |
| `operandPermutation` | false | false | true | 엔진 독립 |
| `mergedHandlers` | false | false | true | hardened |
| `handlerMba` | false | false | true | |
| `asyncMeshHopping` | false | false | true | |
| `fiberInterleaving` | false | false | true | |
| `decoyRatio` | 0 | 0 (opt-in 0.15) | 0.35 | |
| `perCallDecode` | false | false | false | `constRecord`와 별개 |
| `constRecord` | false | false | true | hardened 전용 |
| `hotLoopDomainEncode` | false | false | true | |
| `entangledCanopy` | false | false | true | balanced 동결, e에서 재평가 |
| `rollingFetch` | false | false | true | hardened |
| `reversibleDecoys` | false | false | true | `fiberInterleaving` 필요 |
| `tamperResponse` | `passive` | `passive` | `degrade` | hardened 기본 변경 |
| `nodeCount` | 1 | 3 | 4 | `resolvePresetNodeCount` |
| `maxResidentNodes` | - | 4 | 4 | |

**의존성 불변식**

* `rollingFetch` → `chaos.enabled && seal && entangledCanopy && constRecord`.
* `constRecord` → `keyBlinding && zeroIntrinsicCore`.
* `hotLoopDomainEncode` → `chaos.boundaryEntanglement`.
* `reversibleDecoys` → `fiberInterleaving`.
* `constRecord` → `zeroIntrinsicCore`.
* `degrade` → `rollingFetch` 강제(다중 노드 카오스 실패 시 단일 노드 롤링 폴백).
* `roleBlindMixing` 검증은 `preset === 'hardened'` 고정에서 기능 의존성 검증으로 완화하되, `MESH_PROFILES.balanced` 기본값 불변은 단위 테스트로 고정한다.

---

## 6. Wire v6

### 6.1 버전

* `WIRE_VERSION = 6`. 구 Wire 호환은 폐기한다(`ADR-0009`). `c-1`에서 적용했다.

### 6.2 상수 태그

| 태그 | 값 | 용도 |
| :--- | ---: | :--- |
| `TAG_UNDEFINED` | 0 | |
| `TAG_NULL` | 1 | |
| `TAG_FALSE` | 2 | |
| `TAG_TRUE` | 3 | |
| `TAG_NUMBER` | 4 | Float64 |
| `TAG_STRING` | 5 | 평문 UTF-16 |
| `TAG_BIGINT` | 6 | |
| `TAG_REGEXP` | 7 | |
| `TAG_BLINDED_STRING` | 8 | UTF-16 마스킹 |
| `TAG_BLINDED_STRING_WTF8` | 9 | WTF-8 마스킹 |
| `TAG_PALETTE_STRING` | 10 | `zeroIntrinsicCore` 팔레트 인덱스 레코드 |

### 6.3 함수 플래그

| 상수 | 값 | 용도 |
| :--- | ---: | :--- |
| `FLAG_ASYNC` | 1 | async |
| `FLAG_ARROW` | 2 | arrow |
| `FLAG_NODES` | 4 | mesh nodes |
| `FLAG_ENGINE` | 8 | function engine |
| `FLAG_CHAOS` | 16 | chaos edge table |
| `FLAG_ISA` | 32 | physical opcodes |
| `FLAG_ROOT_KEY` | 64 | `fn.rk` (rolling/`degrade`) |
| `FLAG_EXPECTED_HASH` | 128 | `fn.eh` (hardened `passive`/`trap` override) |

`FLAG_INIT_SEED = 64`은 **폐기**한다. `fn.rk`가 그 자리를 대체한다.

### 6.4 노드 플래그

| 상수 | 값 | 용도 및 불변식 |
| :--- | ---: | :--- |
| `NODE_FLAG_ENGINE` | 1 | `o.e` |
| `NODE_FLAG_PERMUTATION` | 2 | `o.y` |
| `NODE_FLAG_DIGEST` | 4 | `o.d` — `degrade`에서는 생략 |
| `NODE_FLAG_SEALED` | 8 | `o.l = 1` |
| `NODE_FLAG_QUIESCENT` | 16 | Tier 1 휴면 슬롯 varint 비트셋 `o.q` |
| `NODE_FLAG_ROLLING` | 32 | Rolling Fetch `o.r = 1`; 검증기가 `MESH_JUMP`/`catchNode` 거부 |
| `NODE_FLAG_PATH_HASH` | 64 | 경로 누적 상태 확장 예약 |
| `NODE_FLAG_ARCH` | 128 | V2-9 이종 아키텍처 ID 예약 |

### 6.5 필드 규약

* `fn.rk`: `u32`, `FLAG_ROOT_KEY`. `rk = R_0 ^ H_full_expected`. `degrade`/rolling 함수에 필수.
* `fn.eh`: `u32`, `FLAG_EXPECTED_HASH`. `H_full_expected`. hardened에서 `passive`/`trap`을 명시 override한 경우에만 방출.
* `o.d`: `K[k+1]`. `degrade`에서는 wire/`nodeExpr` 방출 시에만 생략하고, 빌드 중 메모리에는 유지한다.
* `o.r`: rolling 여부.
* `o.q`: quiescent 슬롯 비트셋(varint).
* `o.k`: hardened 문자열은 `{ z: 1, m, b }` 레코드. `TAG_PALETTE_STRING`과 함께 사용.
* Domain codec은 별도 wire 테이블 없이 chaos edge tail의 `OP_AFFINE`(tag 3)/`OP_XOR_MASK`(tag 4)로 직렬화한다.
* packed superop spec 테이블은 싣지 않는다. 생성 런타임은 build-time 아암을 사용한다. `unpackProgram`은 `superops`를 복원하지 않으므로 테스트 비교에서 제외하거나 `{ superops }`를 별도 전달한다.

---

## 7. Silent Poisoning + ConstRecord

### 7.1 체인 분리

`sealProgramNodes` 시그니처를 바꾸지 않기 위해 **K / H_ch / H_full** 3단계로 분리한다.

```text
K[0]     = chaos?.length ? digestChaos(chaos, DIGEST_SEED) : DIGEST_SEED
K[k+1]   = digestNode(sealedNodes[k], K[k])
           // engine, ciphertext code, permutation만 폴딩 (기존 digestNode)
H_ch     = foldHandlers(K[N], nodes[0..N-1].h)
H_full   = foldConsts(H_ch, nodes[0..N-1].k)

R_k      = deriveSubSeed(seed, `rk:${fnId}:${k}`) >>> 0
rk       = (R_0 ^ H_full_expected) >>> 0
f.dk     = (H_full_live ^ fn.rk) >>> 0
```

* `K`는 노드 언실 키 전용이다. `sealProgramNodes`는 기존처럼 `K[k]`로 `nodeKey(fnId,k,K[k])`를 만든다.
* `H_full`은 poisoning 전용이다. `dk_0`와 `perCallKey`(활성 시)에 소비된다.
* `fn.rk`/`fn.eh`는 `H_full` fold에서 제외한다.
* `H_ch`/`H_full`은 `fnId`별 1회 캐시한다. `poolGen`은 사용하지 않는다. 정본 암호문은 실행 중 불변이므로 재계산은 보안 이득 없이 콜드 스폰 지연만 만든다.

### 7.2 핸들러 정규화

빌드 타임 `VmNodeCode.handlers` 객체 배열과 런타임 `n.h` 튜플은 형태가 다르다. 다음 5워드로 정규화한다.

```text
[tryStart, tryEnd, catchOffset, catchSlot ?? -1, catchNode ?? -1]
```

`n.h`가 없으면 길이 0을 먼저 폴딩한다.

### 7.3 문자열 상수 표현 (constRecord)

* `perCallDecode`와 **독립된** `constRecord` 게이트를 둔다. `hardened`만 true, `balanced`는 false로 동결한다.
* 전역 인터닝을 유지한다.
  * `b = xorStream(paletteIndices(str), maskSeed)`
  * `m = maskSeed`
  * 런타임 `n.k[i] = { z: 1, m, b }`
  * `perCallDecode: false`이면 `readConst`가 `xorStream(v.b, v.m)` 결과를 레코드의 런타임 `t` 필드에 1회 메모이제이션한다.
  * `perCallDecode: true`이면 기존 `_ck` 프레임 LUT 경로를 사용한다.
* **`H_ch`를 문자열 디코드에 섞지 않는다.** `H_full`이 `dk_0`/`perCall`을 오염시키는 단일 경로다.
* 레코드의 런타임 `t` 메모는 wire/해시 입력에서 제외한다. `H_full`은 `{z, m, b}`만 fold한다.
* packed 경로의 팔레트/레코드 상주는 `V2-8c`의 `TAG_PALETTE_STRING`/`_u` 작업을 선행 조건으로 한다. `c-1`에서 packed 팔레트 레코드와 `constRecord` 게이트를 적용했다.
* `c-3`에서 literal과 packed 모두 `n.k[i] = { z:1, m, b }`로 상주하고 `_rc`가 최초 읽기 시 `t`에 메모한다. public `unpackProgram` 참조 리더는 기존처럼 평문으로 디코드한다.

### 7.4 상수 fold 범위

* **완전 커버**: `string`(constRecord `tag 10 + m + b.length + b`), 정확 `Int32`(`tag 4 + v >>> 0`).
* **태그 단독**: `undefined`(0), `null`(1), `false`(2), `true`(3), `-0`(5), `NaN`(6), `Infinity`(7), `-Infinity`(8), 비정수 유한 double(9), `bigint`(11), 기타 객체(12).
* 태그 단독 상수는 **값 변조를 감지하지 않는다.** 보안 상수로 사용하지 않는다는 전제를 문서화한다.

### 7.5 `fn.rk`의 의미

* `fn.rk`는 **1-word 패치 비용 장치**다. 비밀 키도, 해시 오라클 제거 수단도 아니다.
* 원본 번들에서 `H_full_expected`를 계산하면 `R_0 = rk ^ H_full_expected`가 복원되고, 변조 후 `rk' = R_0 ^ H_full_live`로 재패치할 수 있다.
* `seed` 비공개성에 의존하지 않는다. `R_k`도 `seed` 파생값이므로 공격자가 seed를 알면 복원된다.
* 방어 효과는 "변조자가 `H_full_live` 재계산과 `fn.rk` 동반 수정을 해야 한다"는 비용이다.

### 7.6 순환 방지 불변식

* `CHAOS_JUMP` 티켓의 `salt`, `edgeId`, 타깃 상태는 `R_k`와 `seed` 파생값만 사용한다. `H_full`을 절대 참조하지 않는다.
* `R_k`는 node k의 rolling fetch 마스크와 node k로 향하는 모든 `CHAOS_JUMP`의 타깃이다.
* `K[0]`의 chaos digest는 티켓을 포함하지만, 티켓이 `H_full`을 참조하지 않으므로 고정점이 생기지 않는다.
* `rk`/`eh`는 `H_full` fold에서 제외한다.

### 7.7 `dk_0`와 롤링

* `mf`는 `f.dk = (H_full_live ^ fn.rk) >>> 0`로 초기화한다.
* 무변조 시 `f.dk = R_0`이므로 node 0 fetch 마스크와 `CHAOS_JUMP` 복귀 타깃이 일치한다.
* `CHAOS_JUMP` outKey32는 타깃 node의 `R_k`로 수렴한다. c-2 구현은 `outKey32 = outRoute32 ^ kt`, `kt = R_target ^ targetRoute`를 사용하고, 중간 hop은 `key = 0`으로 고정한다.
* hot 노드는 평문 opcode를 유지하고 `f.dk`는 다음 `CHAOS_JUMP`의 `s0` 입력으로만 쓴다. c-2는 그래프의 `isHot` 노드를 롤링에서 제외한다.
* cold 노드는 `fetchMask(dk, pc)`로 opcode 워드를 디코드한다.

```text
fetchMask(dk, pc) = (imul32(dk ^ (pc * 0x9e37), 0x85ebca6b) >>> 24) & 255
encodedWord[pc]   = physOp ^ fetchMask(R_k, pc)
```

`pc * 0x9e37`과 `imul32`는 빌드/런타임에서 동일한 32비트 래핑 헬퍼를 사용한다.

### 7.8 평문 진입 금지

* `rollingFetch` 함수는 다음 조건을 모두 만족해야 한다.
  * `MESH_JUMP` 0개.
  * `handler.catchNode !== undefined` 0개.
  * 모든 크로스노드 전이가 `CHAOS_JUMP`로 치환됨(또는 단일 노드).
* `try/catch/finally`와 `AWAIT → resumeBlock`은 `mesh/regions.ts` DSU로 같은 region에 묶여 있으므로 동일 노드 내 전이만 발생한다.
* `validateProgram`에 `NODE_FLAG_ROLLING` 불변식을 추가해 위반을 `chaos_contract` 에러로 거부한다.
* 예외/`AWAIT` 재개가 같은 노드 안에서 일어나므로 `catchKeyDelta`는 폐기한다.

### 7.9 적용 범위와 제외

**적용**: 최소 1개의 콜드/롤링 노드 또는 `CHAOS_JUMP` 엣지를 가진 메쉬 함수, 또는 `perCallDecode: true` 함수.

**제외**: `perCallDecode: false`이면서 함수 전체가 단일 핫 노드(`nodes.length === 1 && nodes[0].isHot === true`)이고 무카오스인 함수. 이 경우 `H_full` 소비자가 없으므로 `degrade`의 조용한 오염이 발생하지 않는다. `passive`/`trap` override 시에는 `fn.eh` 비교로 커버한다.

### 7.10 `tamperResponse` 동작 경계

| 모드 | 기본 | wire 기대 해시 | 런타임 비교 | 변조 시 |
| :--- | :--- | :--- | :--- | :--- |
| `degrade` | hardened | 없음(`nd.d`·`fn.eh` 생략) | 0회 | 조용한 오염: `H_full`이 `dk_0`/`perCall`을 오염 |
| `passive` | balanced | balanced `nd.d`; hardened override `fn.eh` | 첫 활성화 1회 | `RangeError("vmify: mesh node integrity check failed")` |
| `trap` | opt-in | `fn.eh` | 첫 활성화 1회 | `debugger;` 후 동일 `RangeError` |

현재 구현도 `degrade`만 비교를 생략하고 `passive`/`trap`은 throw한다. `trap`만 `debugger`가 추가된다.

### 7.11 빌드/방출 순서

* `sealProgramNodes`는 `K`와 `o.d`를 빌드 중 유지한다. `plainNodeCodes`/`previousNodeDigest`가 `d`를 필요로 하기 때문이다.
* `degrade`의 `o.d` 생략은 `serialize.ts`와 `nodeExpr` 방출 시점에만 적용한다.
* 런타임 `NodePool`은 `ns[k-1].d` 대신 `K[k]` 캐시를 사용한다.

---

## 8. V2-8b-1 — 엔진 독립 오퍼랜드 순열

### 8.1 결정

* **엔진 독립 순열**을 채택한다. `EngineMaps.operandPerm` 인터페이스는 유지하되, 4개 엔진 엔트리가 **동일한 테이블 참조**를 공유한다.
* 근거:
  * 엔진 다형성은 256 오피코드 전단사(`isa:${engine}`)와 디스패처 토폴로지가 담당한다.
  * 엔진별 순열은 `buildNativeArmMap`을 엔진 수만큼 복제해 심볼/코드 크기를 키우고 gzip 중복 제거를 깨뜨린다.
  * AI 리프팅 방어 효과는 핸들러 데이터플로우 파싱 없이 operand 역할을 식별할 수 없다는 점에서 동일하다.

### 8.2 API

```ts
buildEngineMaps(seed, {
  operandPermutation?: boolean;  // default false
  mergedHandlers?: boolean;      // default false
}): readonly EngineMaps[]
```

* `EngineMaps`에 `operandPerm: readonly (readonly number[])[]` 추가.
* `operandPermutation: false`이면 전 op 항등 순열.
* `128..143`은 항등 순열(`undefined`/빈 배열).
* 4개 엔진의 `operandPerm`은 동일 참조.

### 8.3 순열 키

* `mergedHandlers && MERGEABLE.has(op)` → `sig:${definition.operands.join(',')}`.
* 그 외 → `op:${logicalOp}`.
* 엔진은 키에 포함하지 않는다.
* `MERGEABLE` 집합(또는 `mergeSignatureOf(op)`)은 `isa/maps.ts` 또는 `isa/spec.ts`로 옮긴다. `arch/register/merge.ts`가 이를 import하고, `isa/` → `arch/` 역방향 의존을 만들지 않는다.

### 8.4 재배치 방향

```ts
// remap.ts: 원본 code에서 읽고 새 remapped에 기록
for (let i = 0; i < arity; i++) {
  remapped[pc + 1 + perm[i]!] = code[pc + 1 + i]!;
}

const wordOffset = (op: number, logicalIndex: number): number =>
  1 + (operandPerm[op]?.[logicalIndex] ?? logicalIndex);
```

* 2-오퍼랜드 스왑 `[1,0]`은 자기역원이라 방향 오류를 숨긴다. 3-사이클(`[2,0,1]`)을 반드시 테스트한다.
* `remapped`는 `new Uint16Array(code)`로 시작한다. 제자리 대입 금지.
* 명령어 총 길이는 불변이므로 `T`(분기/재개 오프셋) 워드의 값 자체는 유효하다. 읽는 위치만 `wordOffset`을 경유한다.
* `resolveMeshTargets`, chaos 패치, catch 픽스업은 재배치 이전에 완료한다.

### 8.5 아암/병합 수정

* 오프셋은 **아암 맵 조립 시점**에 op별 1회 적용한다. `arch/register/operand-words.ts`의 `applyOperandOffsets(body, code, pc, offsetOf(op))`가 `code[pc + k]` 형태의 워드 읽기만 `1 + perm[k-1]`로 다시 쓴다.
  * 코드 워드 읽기의 유일한 형태가 `index(code, pc + <literal>)`이므로(일반·병합·슈퍼오퍼 아암 전수 확인) 누락 지점이 없다.
  * `emitArithmetic`의 `target/left/right`처럼 여러 op가 공유하는 식 노드가 있으므로 변환은 **복사**로 수행한다.
* 적용 지점은 `emitter.ts`의 두 곳이다.
  * `armBodies` 생성 시 `buildNativeArmMap` + `buildNativeSuperopArms`의 각 엔트리.
  * `buildMergedArm` 호출 직후. 그룹은 같은 시그니처를 공유하므로 `group[0]`의 순열을 쓴다.
* `advance`(pc 전진)와 `p = code[pc]`(opcode 읽기)는 변환 대상 패턴이 아니다.
* 슈퍼오퍼(`128..143`)는 항등 순열이라 같은 경로를 통과해도 변화가 없다.

### 8.6 프리셋/벤치 동기화

* `fast`, `balanced`는 `operandPermutation: false`로 바이트 동결.
* `hardened`만 true. 고정 해시 골든은 fast packed에만 있으므로 재고정 대상이 없고, hardened는 크기(`G-2`)·해밍(`preset-gate`)·오라클 패리티 게이트로 검증한다.
* `packages/bench/src/preset-runtime.ts`, `run-m33-gates.ts`, 코어 `prepared.ts` 모두 `{ operandPermutation: profile.operandPermutation, mergedHandlers: profile.mergedHandlers }`를 전달한다.
* `buildEngineMaps(seed)` 기본값은 `{ operandPermutation: false, mergedHandlers: false }`로 기존 단위 테스트 호환.

### 8.7 검증

* `isa-maps.test.ts`: 기본/비활성 항등, `128..143` 항등, 단일 오퍼랜드 항등, 전 오퍼랜드 디레인지먼트, `mergedHandlers: true`일 때 동일 시그니처 순열 참조 공유, 비병합 다중 오퍼랜드 독립 순열, 시드 결정론.
* `operand-perm.test.ts`: 3-사이클 방향(`remapped[pc + 1 + p[i]] = code[pc + 1 + i]`), instruction boundary·`T` 값 불변, 아암/remap 오프셋 일치, `mergedHandlers` × 다중 시드 실행 패리티.
* `size-gate.test.ts`, `preset-mesh.test.ts`: fast/balanced 해시·크기 1바이트 불변, hardened 오라클 패리티.

---

## 9. V2-8b-2 — 콜드 의미론적 슈퍼오퍼 `136..143`

### 9.1 범위

* `COLD_SUPEROP_BASE = 136`, `MAX_COLD_SUPEROPS = 8`, 전체 슈퍼오퍼 대역 `128..143`.
* 1차 템플릿 3종, 모두 `flow: 'next'` 비분기. id는 고정이다.
  * `load-global-prop` (136) `['W','C','C']`
  * `get-prop-const` (137) `['W','R','C']`
  * `const-add-i32` (138) `['W','R','C']` (`CONST_ADD_ANY` 금지: JS `+` 의미 혼입 방지)
* `139..143`은 예약. 분기 결합(`CONST_EQ_JMP` 등)은 `Assembler.dynamicSuperop`의 label fixup 미지원 때문에 제외한다.

### 9.2 표현과 매칭

* `DynamicSuperopSpec`에 `template?: ColdSuperopTemplate`을 추가한다. 콜드 스펙의 `steps`는 실행용이 아니라 **효과 기술용**이며, `checkDefiniteAssignment`가 이 스텝으로 슬롯 쓰기를 추적한다. 핫 슈퍼오퍼는 기존 `steps` 재생을 유지한다.
* `isSuperopId`가 `128..143`을 인식하고 `dynamicSuperopSpec`이 이를 사용한다. `instructionSize`/`registerDefinitionOf`/`collectUsedOpcodes`는 id 범위를 가정하지 않는다.
* 매처는 `block.isHotLoop !== true`이고 `coldSuperops`가 켜진 경우에만 동작한다.
  * `CONST` + `GET_PROP`/`ADD_I32`: CONST가 소비자 바로 앞, CONST 슬롯의 함수 전역 읽기 횟수 1, 슬롯 피연산자가 CONST 슬롯과 다름.
  * `LOAD_GLOBAL` + `CONST` + `GET_PROP`: 두 임시 슬롯 모두 읽기 1, `LOAD_GLOBAL` dst와 CONST dst가 다름.
  * 소비자 위치에서 static fusion이 시작되면 콜드 매칭을 건너뛴다(`shadowsStaticFusion`).
  * 소비한 구간은 `trackConst`로 `constNums` 상태를 갱신해 후속 static fusion이 오염되지 않게 한다.
* 매칭된 템플릿만 `plan.superops`에 고정 id로 들어간다.

### 9.3 `'C'` 인터닝과 아암

* `emitSpan`의 콜드 분기가 `module.constants[constIdx]`를 `Assembler.constantIndex`(public)로 노드 const 풀에 인터닝한다.
* `LOAD_GLOBAL` 이름 상수가 문자열이 아니면 콜드 융합을 포기하고 원본 3개 op를 그대로 방출한다.
* `buildSuperopArm`은 `spec.template`이 있으면 `buildColdSuperopArm`으로 분기한다. `'C'`는 `env.readConst(c[pc + k])`, `get-prop`은 GET_PROP 아암과 동일한 null 검사·`TypeError` 문구를 쓴다.
* 오퍼랜드 오프셋은 b-1의 `applyOperandOffsets`가 슈퍼오퍼 아암에도 적용되지만 현재 `128..143`은 항등 순열이다.

### 9.4 게이트와 packed

* `MeshProfile.coldSuperops`(fast/balanced `false`, hardened `true`) → `runRegisterPipeline({ coldSuperops })` → `RegisterCompileOptions`. `PipelineRecipe`는 바꾸지 않는다. `balanced`는 `dynamicSuperops`가 켜져 있어도 콜드 융합이 꺼져 바이트 동결이 유지된다.
* `coldSuperops`는 `dynamicSuperops`를 요구한다.
* 생성 런타임은 build-time 아암을 쓰므로 wire에 superop spec 테이블이 필요 없다. `unpackProgram`은 `superops`를 복원하지 않지만 packed 실행에는 영향이 없다.
* `pack.test.ts`의 `toEqual(program)` 비교에 콜드 슈퍼오퍼 픽스처가 생기면 `superops`를 제외하고, `validateProgram`에는 `{ superops }`를 전달한다.

---

## 10. V2-8b-3 — 온도 기반 파티셔닝 + 다중 핫 엔진 + `_d0.._d{N-1}`

### 10.1 `planThermalFunction` (`V2-8b-3a`)

* `mesh/partition.ts`의 `thermal: true` 경로. `buildRegions`의 DSU(SCC, try/finally, `AWAIT → resumeBlock`)를 그대로 쓰고, `loopDepth >= 1` 블록을 hot으로 본다.
* hot 리전을 **hot 엣지로 연결된 컴포넌트**로 합친다. 컴포넌트 단위로 전용 노드를 배정하므로 hot 엣지가 노드를 넘지 않는다.
* 엔트리 리전은 node 0. 남은 hot 컴포넌트는 첫 블록 순서로 전용 노드에 배정한다.
* 예산 초과 시 앞쪽 컴포넌트만 전용 노드로 두고, 나머지는 가장 작은 hot 노드에 병합한다. 컴포넌트 사이에는 hot 엣지가 없으므로 불변식이 유지된다. 아키타입 폴백은 쓰지 않는다.
* 남은 cold 리전은 시드 셔플 후 크기 균형으로 cold 노드에 분배한다.
* **카모플라주 스필오버**: hot 노드에 직접 CFG 인접하고 바깥 successor가 없는 cold 리프 리전만, 리전 크기 ≤ `MAX_HOT_SPILLOVER_BLOCKS`(2)와 추가 오피코드 ≤ `MAX_HOT_EXTRA_OPCODES`(4) 한도에서 합류시킨다. try/catch/finally·`AWAIT` 리전은 제외한다.
* 엔진: 시드 순열 `[0..3]`. hot 노드는 서로 다른 엔진을 우선 배정하고 cold 노드는 남은 엔진을 순서대로 받는다. `MeshFunctionPlan.nodeEngines`로 반환해 `graph/partition.ts`가 `engineVariant`로 쓴다.
* 배정 후 기존 `verifyArchetypeLayout`을 재검증하고, 실패하면 단일 노드 폴백한다.
* 게이트: `MeshProfile.thermalPartition`(fast/balanced `false`, hardened `true`) → `runRegisterPipeline({ thermalPartition })` → `partitionModule`. `balanced`는 바이트 동결.
* V8 측정(hardened, seed 1, 20k iter, 5 rounds): `k-int-hash` 39.0 → 20.7 ns/op, `k-array-scan` 32.7 → 24.7 ns/op. 스필오버 캡을 0으로 낮출 필요가 없었다.

### 10.2 엔진 디스패처 분리 — `_d0.._d{N-1}` (`V2-8b-3b`)

* 단일 `_dr` 안에 엔진 루프를 인라인하지 않고 `engineSets`에서 얻은 실제 엔진마다 `_d<engine>` 노드 슬라이스 함수를 만든다. 엔진 수는 4로 고정하지 않는다.
* `_dk`는 내부에 `for(;;)`와 `switch`를 소유하고, **노드 슬라이스 진입 단위**로 호출된다. 명령어 단위 함수 호출은 없다.
* `_dk`는 `_dr`의 클로저로 `fs`/`frame`/`code`/`consts`/`slots`/`this`/`pc`/`fiberLeft`/`counters`를 공유한다. frame 상태를 함수 경계마다 복사하지 않는다.
* 동일 엔진 `CALL*`/`RET`는 `_dk` 내부에서 프레임 push/pop 후 루프를 계속한다. 팔 내부의 디스패치 재시작은 split 모드에서 `continue`로 방출되고, 루프 상단의 엔진 검사가 전이 여부를 판정한다.
* `_d<engine>` 복귀 조건 5가지:
  1. 타 엔진 노드 전이(`f.en !== k`): 루프 상단 검사 후 `return 1`
  2. 최상위 프레임 반환: `{k:0,v}` / async root `{k:1}` 객체 반환
  3. `AWAIT`/비동기 홉 중단: `{k:2,r}` 객체 반환
  4. 미포착 또는 타 엔진 핸들러 예외: `_dk`에서 throw → `_dr`의 단일 `handlerSearch`
  5. 파이버 슬라이스 예산 소진(`left <= 0`): `MESH_JUMP`/`CHAOS_JUMP`의 `fiberSlice`가 `return 2` → `_dr`이 handler-aware `_fs`로 재충전
* `_dr`은 `switch (f.en|0)`로 해당 `_dk`를 호출하고, 숫자 `1`은 재디스패치, `2`는 fiber 재충전, 객체는 완료로 전달한다. `engineSets`에 없는 엔진은 기존과 같이 `Bad engine`으로 거부한다.
* hot node를 가진 엔진은 `selectDispatcherTopology`에서 `flat-switch`로 고정한다. `hotEngines`는 `runRegisterPipeline`이 그래프의 `isHot` 노드에서 계산해 `CompiledPresetModule`→emitter로 전달한다.
* 게이트: `thermalPartition`이 true이고 hot 엔진이 하나 이상이며 실제 엔진이 2개 이상일 때만 split한다. fast/balanced는 기존 AST 경로를 그대로 타서 바이트가 동일하다.
* Tier 2 슬롯 마스크 인터셉터는 아직 구현 전이다. `hotEngines`가 emitter까지 전달되므로 §12에서 hot 엔진 제외 조건을 바로 사용할 수 있다.

### 10.3 적응형 엔진 풀 (`V2-8b-3b`)

* `MeshProfile.maxEngines`를 추가한다. `fast`는 1, `balanced`는 4로 고정하고, `hardened`는 기본 6이며 사용자 override를 1..16으로 제한한다. `fast`/`balanced`의 `maxEngines` 변경은 거부한다.
* hardened는 모듈의 메쉬 노드 수 `M`과 hot 컴포넌트 수 `H`로 실제 엔진 수를 정한다.
  * `M <= 1`이면 1.
  * `maxByDensity = max(2, floor(M/2))`, `upper = min(maxEngines, maxByDensity)`.
  * `lower = min(upper, max(2, min(H, upper)))`로 hot 컴포넌트가 우선 전용 엔진을 받게 한다.
  * `count = lower + prng('engines:count').nextInt(upper - lower + 1)`.
* `isa/maps.ts`의 `buildEngineMaps`는 `engineCount`를 받아 0..N-1 맵을 만든다. `compilePresetModule`이 실제 `engineCount`를 구해 파티셔닝과 remap에 같은 값을 쓴다.
* `graph/partition.ts`의 role-blind 혼합은 `engineCount` 범위로 제한한다.
* **`CALL_DIRECT` 친화도**: hot 노드에서 직접 호출하는 함수의 엔트리 노드는 호출자와 같은 엔진을 우선 배정한다. 엔트리 노드가 hot이면 multi-hot 분리를 위해 건드리지 않는다.
* V8 측정(hardened, seed 1, 20k iter, 5 rounds): `k-int-hash` 14.5 ns/op, `k-array-scan` 18.6 ns/op. b-3a(20.7/24.7)보다 개선됐고, fast/balanced 바이트 해시는 HEAD와 동일하다.

---

## 11. V2-8d — 도메인 인코딩 핫 루프

### 11.1 전제

* `graph/liveness.ts` 신설: 블록별 `liveIn`/`liveOut`, 정적 `int32Closed`, def-use/constant 추적.
* `graph/loop-domain.ts` 신설: 핫 리전 슬롯 적격성 판정, IR 변환, `DomainCodecSpec` 부착.
* `mesh/types.ts`의 `MeshEdge`에 codec 부착 지점을 추가한다.
* `oddInverse`는 빌드 타임에 계산해 상수로 굽는다(`runtime/chaos/invertible.ts`의 구현 참조).

**v1 구현 (d-1~d-3)**

* `graph/liveness.ts`는 함수 전체 블록을 정규화한 뒤 `liveIn`/`liveOut`, 연산 지점별 `int32`/상수 팩트(`before`)를 제공한다.
* `graph/loop-domain.ts`는 `node.id !== 0`, `isHot`, 예외 없음, `nodes >= 2` 조건의 노드만 본다. `CONST`/`MOV`/`ADD_I32`/`SUB_I32`/`MUL_I32`/`IMUL32`/`BIT_XOR`/`BIT_NOT`/`CHECK_TDZ` 닫힘만 사용하고, 인코딩/디코딩이 필요한 `MOV` 경계는 노드 안에서 `CONST` + `IMUL32`/`BIT_XOR`로 변환한다.
* `MeshEdge` 대신 chaos edge의 `encodeCodecKey`/`decodeCodecKey`로 codec을 붙인다. 브리지 블록을 지나는 조건 분기도 목적지 기준 키로 매칭한다.

### 11.2 적격 조건

* 도메인 인코딩 대상: `fn.nodes !== undefined && fn.nodes.length >= 2 && node.id !== 0 && node.isHot === true`.
* 해당 node로 들어오는 모든 크로스노드 엣지가 `CHAOS_JUMP`여야 한다.
* `node 0`이 hot이거나 `nodeCount === 1`이면 해당 node의 도메인 인코딩을 롤백한다. `mf`는 수정하지 않는다.
* 핫 루프 내부에 예외 발생 가능 op가 있으면 제외한다.

### 11.3 아핀/선형 도메인

```text
E(x)   = (a*x + b) mod 2^32,  a odd
D(x')  = ((x' - b) * a^-1) mod 2^32

E(x + y) = E(x) + E(y) - b
E(x + C) = E(x) + (a*C)
E(x - y) = E(x) - E(y) + b
E(x - C) = E(x) - (a*C)
E(v * C) = E(v) * C            (b = 0인 linear_mul에서만)
```

* `b = 0` (`linear_mul`): 상수 곱셈과 가감산이 추가 명령 0개로 닫힌다. `E(0) = 0` 노출을 감수한다.
* `b != 0` (`affine`): 상수 곱셈은 `b(1-C)` 보정이 필요하다. 동적 슈퍼오퍼로 융합할 때만 허용한다.
* 변수 × 변수는 두 경우 모두 제외한다.
* `a*v`, `aInv*x`, `a*C`, `b*C`, `v*C`는 **반드시 `IMUL32`/`_im`** 을 사용한다. JS `*`는 2^53 정밀도 한계가 있다.
* `MUL_I32`(`(a*b)|0`)는 `Math.imul`과 큰 int32에서 결과가 다르므로 도메인 곱셈에 쓰지 않는다.
* 예외: `v`가 정적 `int32Closed`이고 `C`가 컴파일 타임 정수이며 `|C| <= 2^22`이면 `|v*C| <= 2^53`이 보장되므로 `MUL_I32`로 승격할 수 있다. `C`가 런타임 슬롯이면 승격 금지.

### 11.4 XOR 도메인

```text
E(x)     = x ^ M
E(x ^ y) = E(x) ^ E(y) ^ M      // 변수 XOR: +1 op
E(x ^ C) = E(x) ^ C             // 상수 XOR: 0 op
E(~x)    = ~E(x)                // 0 op
```

* 0-op 닫힘 집합: `MOV`, `CONST`(`C ^ M` 폴딩), `BIT_NOT`, 비인코딩 루프 불변값과의 `BIT_XOR`, 인코딩 슬롯 간 `SEQ`/`SNEQ`(정적 int32 쌍에 한정한 `EQ`/`NEQ`).
* 두 인코딩 슬롯 간 `BIT_XOR`는 `+1 op`이며 핫 슈퍼오퍼 융합 시에만 허용.
* `SHL`/`SHR`/`USHR`/`ROTL`은 `M ^ (M << k)` 같은 보정 상수가 필요해 0-op이 아니다. 1차 적격 집합에서 제외한다.
* `BIT_AND`/`BIT_OR`는 `M = -1` 쌍대 변환에서만 닫히고, 같은 node에서 평문 슬롯에 해당 op가 쓰이면 전역 해석이 깨진다. 1차에서 제외한다.
* `LT`/`GT`/나눗셈/모듈로는 두 도메인 모두 비적격이다.
* `-0`/`NaN`은 정적 `int32Closed`/`isExactInt32` 검사로 배제한다.

### 11.5 FNV-1a 한계

`kernelIntHash`의 `h`는 한 루프에서 `BIT_XOR`/`USHR`(GF(2)^32 선형)와 `Math.imul`(Z_2^32 선형)을 번갈아 수행하므로 단일 정적 도메인으로 닫히지 않는다. 도메인 인코딩의 실제 타깃은 루프 카운터, 선형 누적기(`sum`/`count`), LCG·다항 롤링 해시 상태, 순수 비트 상태다. ARX/FNV 혼합 변수는 동적 슈퍼오퍼 + 상수 블라인딩 + MBA가 담당한다.

### 11.6 엣지 코덱

* 진입 엣지: `DomainCodecSpec { kind:'encode', logicalSlot, mode, a, b, mask }`.
* 탈출 엣지: `{ kind:'decode', logicalSlot, mode, aInv, b, mask }`.
* chaos edge tail:
  * `OP_AFFINE`(tag 3): `o[dst] = (_im(o[src], odd) + add ^ m32 ^ em) | 0`
  * `OP_XOR_MASK`(tag 4): `o[dst] = (o[src] ^ k32 ^ m32 ^ em) | 0`
* tail은 op별 가변 길이다(tag 0..2: 7바이트, tag 3: 13바이트, tag 4: 9바이트). 무변조 실행에서 `m32 == em`이므로 codec은 순수 `E(x)`/`D(x')`로 동작하고, 변조 시에만 값이 오염된다.
* Stage 3 카오스 합성 실패 시 해당 hot node의 변환을 원본 IR로 롤백한다(all-or-nothing). v1은 chaos codec edge를 `invertible-dag` 단일 hop으로 강제하고, 함수 계획이 실패하면 기존 no-entanglement 재컴파일 경로가 partitioned 그래프에서 domain 인코딩 없이 다시 만든다.

### 11.7 `IMUL32` / `_im`

* `ir/types.ts`, `ir/spec.ts`, `ir/oracle.ts`, `arch/register/emit.ts`에 `IMUL32` IR 추가.
* `ir/lower/calls.ts`는 섀도잉되지 않은 `Math.imul(a, b)`를 `CALL_METHOD { intrinsic: 'math.imul' }`로 표시만 한다. `compilePresetModule`이 `zeroIntrinsicCore`일 때 `IMUL32`로 치환한다. `PreparedModule`이 preset 독립이어야 하고 fast/balanced 바이트를 동결해야 하므로 IR lowering 시점에 프로필을 알 수 없다.
* `arms.ts`, `merge.ts`의 `int32Expression`, `superopExpression` 세 곳 모두 `env.imul32`를 사용한다.
* `_im`은 다음 구현으로 고정한다.

```js
const _im = (a, b) => {
  a |= 0;
  b |= 0;
  return (((a & 65535) * b) + (((a >>> 16) * (b & 65535)) << 16)) | 0;
};
```

`a |= 0; b |= 0`은 `Math.imul`의 좌→우 ToNumber 순서와 ToUint32 모듈로를 보존하고, 중간값을 2^48 이하로 제한한다.

---

## 12. V2-8e — 2계층 상태 가역형 파이버 디코이

### 12.1 프레임 필드

* `ms: -1` (XOR 마스킹된 콜드 물리 슬롯 인덱스)
* `mm: 0` (현재 32비트 마스크)
* `mp: -1`, `mq: -1` (핫 노드 휴면 비-정수 슬롯 가역 스왑 쌍)

힙 배열 할당 없이 스칼라 필드만 추가한다.

### 12.2 Tier 1 / Tier 2

* **Tier 1**: `quiescentSlots`(노드 진입·탈출 시 살아 있으나 해당 핫 노드 내부에서 읽거나 쓰지 않는 슬롯) 중 하나를 고른다. 정수면 XOR 마스킹, 객체/문자열이면 `mp ↔ mq` 스왑. 핫 노드 핸들러는 인터셉터 없는 원시 `s[idx]` 접근을 유지한다.
* **Tier 2**: 콜드 노드 슬롯을 `isExactInt32(v)`로 검사해 `f.ms = p; f.mm = mask; s[p] = (s[p] ^ mask) | 0;`을 적용한다.
  * 읽기: `r === f.ms ? (s[r] ^ f.mm) | 0 : s[r]`
  * 쓰기: `d === f.ms`이고 새 값이 정확 int32이면 마스킹 유지, 아니면 `f.ms = -1; f.mm = 0; s[d] = v;`로 리스 해제.
  * 후속 디코이: `delta`를 뽑아 `s[f.ms] ^= delta; f.mm ^= delta;`로 재암호화하거나 리스를 이동.
* `isExactInt32(v)`: `typeof v === 'number' && (v | 0) === v && (v !== 0 || 1 / v > 0)`로 `-0`을 보호한다.

### 12.3 결합/배리어

* `CHAOS_JUMP`/`mf` 진입 시 `outKey32` 파생 초기 마스크 리스를 즉시 건다. 디코이 스케줄러의 `if (isDecoy)` 분기를 끄는 우회를 막는다.
* `_fl(f)` 배리어: `CALL`, `ARR_NEW`, `MAKE_CLOSURE`, `NEW` 등 연속 슬롯 윈도우 op 직전, `onNodeBeforeSwitch`, `_fh` 진입, `AWAIT` 중단 직전, `onFrameRelease`에서 O(1) 복원.
* `NODE_FLAG_QUIESCENT`로 Tier 1 슬롯을 직렬화한다.
* `buildFiberHelper`의 2계층 상태 머신과 `CHAOS_JUMP` 초기 마스크를 결합한다.

### 12.4 검증

`-0`, `NaN`, `0xffffffff`, `BigInt`, 객체, TDZ, 재귀 `walk(40)`, `try/finally`, 크로스노드 `catch`, `AWAIT`(`INV-T1~T4`) 전 경계 무결성. `isDecoy` 분기 강제 비활성화 시에도 진입 초기 마스크가 동작해야 한다.

### 12.5 구현 상태 (v1)

* `MeshProfile.reversibleFiberDecoys`: `fast`/`balanced` 기본 `false`, `hardened` 기본 `true`. `fiberInterleaving`을 요구한다.
* Tier 1: `graph/decoy.ts`가 liveness로 hot node의 `quiescentSlots`를 계산하고, `arch/register/compiler.ts`가 물리 슬롯으로 기록한다. 모든 hot node는 후보가 없어도 `quiescentSlots: []`를 가져 Tier 1/2를 구분한다. literal은 `node.q`, packed는 `NODE_FLAG_QUIESCENT`로 직렬화한다.
* Tier 2: 콜드 노드 진입 시 `f.dk ^ f.k` 파생 마스크로 `f.sl[0..15]` 중 첫 정확 int32 슬롯을 리스한다. hot 엔진은 원시 슬롯 아암, 콜드 엔진은 `readSlot`/`writeSlot` 인터셉터 아암을 사용한다.
* 배리어: `_fl(f)`를 CALL 계열/`ARR_NEW`/`MAKE_CLOSURE`/`NEW`, 노드 전환, 핸들러 진입, `AWAIT`, frame release에 건다. catch slot 기록 직전에도 리스를 해제한다.
* liveness는 BOTTOM 시작 worklist와 미처리 선행 블록 제외로 루프 헤더 상수 사실을 보존하면서 진동을 막는다.

---

## 13. V2-8f / V2-8g / V2-9

### 13.1 `V2-8f` — `features/*` 수직 플러그인화

`V2-8a`~`e`에서 `readSlot`/`writeSlot`, 프레임 필드, pre-table 팔레트 요구사항을 먼저 확정한 뒤 다음을 수직 추출한다.

* key-blinding
* per-call-lut
* integrity-seal
* node-pool
* handler-mba
* runtime-synthesis
* sync-fiber
* async-hop

**f-1 ~ f-6 완료.** `features/registry.ts`가 프로필을 플러그인으로 매핑하고, `RuntimeHooks`의 seam만으로 다음 소유권을 옮겼다.

| 플러그인 | 소유 | 노출 seam |
| :--- | :--- | :--- |
| `key-blinding` | 인터닝 테이블, 팔레트, `_bs` | `onRuntimeStart`, `wrapConstEmit` |
| `integrity-seal` | `_V`/`_vf`, `key-chain`/`poison` | `onFrameValidate` (`FrameInitSymbols.program`) |
| `node-pool` | `_na`/`_nr`/`_ne`, 초기 코드 해석 | `prepareFrame`, `resolveFrameCode`, `extraFrameProperties` |
| `per-call-lut` | `_EK/_PS/_EP/_km/_rv/_ck/_xl`, 프레임 `pk/pl/pn/ep`, epoch, `entry.perCallStats` | `wrapConstRead`, `onFrameEnter`, `onFrameRelease`, `packedFeatures`, `decorateEntry` |
| `handler-mba` | 시드별 `ADD_I32`/`SUB_I32`/`BIT_XOR` MBA 변형 | `wrapInt32Binary` |
| `runtime-synthesis` | `_sy`, Lv.2 outer interceptor, `entry.synthesisMode` | `onRuntimeStart`, `wrapInt32Binary`, `decorateEntry` |
| `sync-fiber` | `_fs`, lease `_fl`/`_le`, slice/decoy 정책, 프레임 `ms/mm/mp/mq`, `entry.fiberStats` | `installKernel`, `extraFrameProperties`, `decorateEntry`, `armInstrumentation`, `onFrameBuilt`, `releaseFrame`, `onSliceResult`, `onNodeScheduler`, `wrapEntryExecution`, `onAsyncStart` |
| `async-hop` | `_hr`, hop 정책, `_sr`의 `hk` 분기, 프레임 `aw/hc/vn`, `entry.hopStats` | `installKernel`, `extraFrameProperties`, `decorateEntry`, `runtimeSupport`, `onResume`, `onAwait`, `onNodeScheduler` |

`useHelperGroup`는 id 기반으로 그룹을 공유하므로 수직 플러그인이 `key-chain`/`poison`을 각자 선언해도 첫 빌드를 재사용한다. 같은 id의 빌더 옵션은 플러그인 간에 일치해야 한다.

f-4에서 emitter의 `perCall` 옵션은 제거했다. 기본 프리셋은 `perCallDecode: false`이므로 fast/balanced/hardened 바이트는 그대로이고, opt-in 출력만 바뀐다. `_xl`은 arms 인라인 호출 대신 `onFrameRelease`로 옮겨 코어 release 함수 안에서 실행한다. 바이트 동결을 위해 `node-pool`의 catch/RET/release 제어 흐름은 여전히 인라인이다.

f-5에서 emitter의 `handlerMba`/`runtimeSynthesis` 옵션과 내부 `mbaBase`/`synthesis` 분기를 제거했다. `handlerMba`는 hardened 기본 on이므로 freeze probe로 hardened 기본 출력까지 동일함을 확인했다. `runtime-synthesis`가 `handler-mba`와 함께 켜지면 `RuntimeSynthesisOptions.handlerMba`로 같은 MBA base를 골라 정적 fallback과 일치시킨다.

f-6에서 emitter는 더 이상 `fiber`/`hops` 이름을 모른다. `DispatcherKernel`은 `_dr`/`_sr`/`_mf`/`P` 같은 안정 심볼만 노출하고, 각 플러그인은 `KernelContribution`으로 프레임 필드·슬라이스·재개·통계를 소유한다. `arms.ts`는 `nodeScheduler`/`awaitHook` 콜백만 호출하며, 노드 전환·AWAIT·resume 분기 문장은 플러그인이 방출한다. `fiber`/`asyncHops`/`reversibleFiberDecoys` emitter 옵션은 제거되고 레지스트리가 플러그인 옵션으로 전달한다.

fast/balanced 바이트 동결을 위해 코어가 원래 예약하던 심볼 슬롯(`continuation`, entry scratch, resume support)은 그대로 유지하고 플러그인이 이를 받아 쓴다. f-6a(`sync-fiber`)는 hardened 20해시가 의도적으로 바뀌었고, f-6b(`async-hop`)는 예약 슬롯을 재사용해 fast/balanced뿐 아니라 hardened까지 60해시 동결을 유지했다.

### 13.2 `V2-8g` — AI Red-Team 벤치마크 하네스

라이선스 키 검증기, 커스텀 해시, 상태 머신, FSM 등 4종 타깃을 `hardened`로 빌드해 자동 역난독화 스크립트/에이전트 하네스로 측정한다.

* 정적 디스어셈블 실패율
* 동적 트레이스 슬롯-평문 불일치율
* 1바이트 변조 탐침 시 에러 없는 오답 유도율
* `G-4` 번들 크기 및 핫 루프 `ns/op` 예산

**구현 완료 (`V2-8g`).** `packages/bench/src/redteam/`가 4종 타깃을 `hardened`/`mode: 'full'`로 빌드하고 `reports/v2-8g-redteam.json`을 생성한다. `redteam-gate.test.ts`가 결정적 하한을 검사한다.

| 지표 | 정의 | seed 1, 256표본 측정 |
| :--- | :--- | :--- |
| 정적 실패율 | 원본 함수명·문자열·숫자 상수·분기 라벨 중 literal 번들(및 webcrack 출력)에서 복원되지 않은 비율 | `62.5%` (타깃 40~100%) |
| 동적 불일치율 | hot-tier 물리 슬롯 읽기/쓰기를 `hotLoopDomainEncode:false` 기준 빌드와 이벤트 순서로 비교한 불일치 비율 | `0.085%` (타깃별 `0.003%~1.23%`, 4종 모두 `aligned`) |
| packed 변조 오답률 | LZSS/base64 payload 바이트 1개를 뒤집었을 때 예외 없이 틀린 값 | `2.7%` (나머지는 디코드 실패) |
| 상수 변조 오답률 | literal 상수 풀 숫자 1개의 최하위 바이트를 뒤집었을 때 예외 없이 틀린 값 | `53.1%` (Silent Poisoning·의미 변조) |
| 예산 | `G-4` hardened `min+gzip ≤ 20,480 B`, `ns/op ≤ 30` | 통과 (타깃 최악 `12,533 B`) |

동적 지표는 `RuntimeHooks.wrapSlotAccess` seam으로 hot-tier 접근만 관측한다. 콜드 디코이는 기존 `G-4` `decoy share` 지표가 담당한다. packed 1바이트는 대부분 전송 계층에서 거부되므로, `degrade`의 조용한 오답은 상수 풀 변조 지표로 측정한다.

### 13.3 `V2-9` — 이종 ISA

`StackArch`/`SubleqArch`는 ROI를 고려해 `V2-9`를 보류(Deferred)한다. `NODE_FLAG_ARCH = 128`은 이때 사용할 예약 비트다. `createPolymorphicPreset(seed)`는 ISA 혼합용으로 예약하며, 디스패처 다형성은 `MeshProfile.dispatcherTopology`로 표현한다.

---

## 14. 검증 전략

### 14.1 원칙

* 전체 Vitest 스위트를 한 번에 돌리지 않는다. 이 환경은 OOM 위험이 있다.
* 변경 파일과 직접 영향받는 계약 검사만 묶어서 실행한다. 같은 성격의 반복 작업은 파일별로 돌리지 않고 묶은 뒤 1회 검증한다.
* 실패 출력은 파일로 저장하고, 실패한 파일만 지정해 재실행한다. 같은 명령을 반복하지 않는다.
* 전체 실행이 꼭 필요하면 `vitest run --maxWorkers=1`, 그래도 OOM이면 디렉터리/패키지 단위로 나눈다.
* `fast`/`balanced` 출력은 b~f 동안 바이트 동일을 유지한다. `hardened`만 의도적으로 변경하고 골든을 재고정한다. f-6a에서 hardened를 재고정했고, f-6b부터는 예약 심볼 슬롯으로 다시 60해시를 동결한다.
* 예외: `V2-8c`의 Wire v6 범프는 모든 packed 직렬화 첫 바이트를 바꾼다. `fast`/`balanced`의 **직렬화 payload는 버전 바이트 이후 동일**하지만, base64/XOR/LZSS를 거친 최종 packed 번들은 그 1바이트 때문에 달라진다. literal 출력은 완전히 동일하다.

### 14.2 마일스톤별 게이트

| 단계 | 핵심 테스트 |
| :--- | :--- |
| b-1 | `isa-maps.test.ts`, `register-isa` 확장, `size-gate`, `preset-mesh` |
| b-2 | `pack` 콜드 superop 픽스처, `register-emitter` 슈퍼오퍼, `differential` |
| b-3a | `thermal-partition.test.ts`, `standalone` `ns/op`(int-hash/array-scan) |
| b-3b | `dispatcher-slices.test.ts`, `mesh-profile`/`isa-maps`, `register-emitter`/`register-chaos`/`async-contract`, six-engine packed, standalone 게이트 |
| c | `entangled-canopy.test.ts`, `silent-poison.test.ts`, `pack`/`wire-vector`, `anti-hook` |
| d | `encoded-hot-loop.test.ts`, `differential`, `k-int-hash`/배열 스캔/FSM |
| e | `reversible-fiber.test.ts`, `async-contract`, `-0`/`NaN`/`BigInt` 경계, `pack`/`wire-vector`, `m33-seeds`/`standalone` |
| f | 플러그인 계약 테스트, `async-contract`/`dispatcher-slices`/`reversible-fiber`, `pack`/`differential`, freeze probe, core/bench 게이트 |
| g | `redteam-gate.test.ts`, Red-Team 리포트(`reports/v2-8g-redteam.json`) 고정 |

### 14.3 Anti-hook 게이트

`hardened` 번들 로드 **이전**에 `Function.prototype.call`, `Math.imul`, `Map.prototype.set`, `String.fromCharCode`, `DataView.prototype.getFloat64`, `Array.prototype.push/slice`를 `throw` 프록시로 오염시킨 VM 컨텍스트에서 `runOracle`과 100% 동일한 결과를 내야 한다.

`V2-8c` 이전에는 packed 경로의 `String.fromCharCode`와 raw chaos `invertible-dag`의 `Math.imul`이 남아 있으므로 최종 0-hook 검증은 c에서 완료한다.

---

## 15. 결정 기록

| 항목 | 확정 |
| :--- | :--- |
| `balanced` 정책 | b~d 바이트 동결. `MeshProfileOverride`로 개별 opt-in만 허용. `V2-8e`에서 기본값 승격 재평가 |
| `V2-8b` 분할 | `b-1` 오퍼랜드 순열 / `b-2` 콜드 슈퍼오퍼 / `b-3a` 온도 파티셔닝 / `b-3b` 디스패처 분리 |
| 마일스톤 번호 | `V2-8f` = features/* verticalization, `V2-8g` = Red-Team harness, `V2-9` = 이종 ISA |
| `tamperResponse` | `degrade`를 Silent Poisoning으로 인플레이스 재정의, hardened 기본값으로 승격. `passive`/`trap` 유지 |
| `H` 커버리지 | `consts` + `handlers` 포함. 문자열/int32는 완전, bigint/비정수 double/객체는 태그 단독 |
| `K`/`H` 분리 | 노드 언실 키 `K`, poisoning `H_ch`/`H_full` 분리. `sealProgramNodes` 시그니처 불변 |
| 문자열 마스크 | 전역 `b`/`maskSeed` 인터닝. `H_ch`를 디코드에 섞지 않음. `H_full`이 `dk_0`/`perCall`을 오염 |
| `fn.rk` | 1-word 패치 비용 장치. 비밀 키/오라클 제거 아님 |
| `dk_0` | `H_full_live ^ fn.rk` → 무변조 시 `R_0`. `CHAOS_JUMP` 타깃도 `R_k` |
| 오퍼랜드 순열 | 엔진 독립 순열. 4개 엔진이 동일 `operandPerm` 참조 공유 |
| Silent Poisoning 범위 | 단일 핫 노드·무카오스·`perCallDecode:false` 함수는 제외. `passive`/`trap`은 `fn.eh`로 커버 |
| `NODE_FLAG` | 16 QUIESCENT, 32 ROLLING, 64 PATH_HASH, 128 ARCH |
| 함수 플래그 | 64 ROOT_KEY, 128 EXPECTED_HASH. `FLAG_INIT_SEED` 폐기 |
| 콜드 슈퍼오퍼 | `136..143`(8개), `flow:'next'` 3~4종. `'C'`는 `readConst`, `wordOffset` 3곳 |
| 도메인 인코딩 | `b=0` linear_mul로 0-op 상수 곱셈. `b!=0`은 보정. 시프트/회전/AND/OR/비교 1차 제외. `MOV` 경계는 노드 내부 `CONST`+`IMUL32`/`BIT_XOR` 변환 |
| `IMUL32` | IR 4곳 + `Math.imul` 표시 lowering + compile-stage 치환 + 3개 아암 `env.imul32`. `_im`은 `a|=0;b|=0` |
| Multi-hot | `_d0.._d3` 노드 슬라이스. 동일 엔진 CALL/RET 내부 처리. 복귀 5조건 |
| 스필오버 캡 | `MAX_HOT_SPILLOVER_BLOCKS=2`, `MAX_HOT_EXTRA_OPCODES=4` |
| 파이버 디코이 | Tier 1 hot `quiescentSlots` + Tier 2 콜드 lease. `reversibleFiberDecoys`는 hardened 기본, `fiberInterleaving` 의존 |
| 디코이 아암 분리 | hot 엔진은 원시 `s[idx]`, 콜드 엔진은 `readSlot`/`writeSlot`. `_fl(f)`는 호출·전환·catch·AWAIT·release 배리어 |
| 디코이 wire | hot node는 후보가 없어도 `quiescentSlots: []`. literal `q`, packed `NODE_FLAG_QUIESCENT`(index list) |
| liveness | BOTTOM 시작 worklist, 미처리 선행 블록 제외, 상수는 단조 증가. 루프 헤더 진동 방지 |
| `V2-8f` f-6 | 부분 수직화 대신 `DispatcherKernel`/`KernelContribution`으로 완전 추출. fast/balanced는 예약 심볼 슬롯으로 동결, hardened는 f-6a에서 재고정 |

---

## 16. 수용한 한계와 잔여 위험

1. **`fn.rk`는 비밀이 아니다.** `H_full_expected`가 원본 번들에서 계산 가능하므로 `R_0`도 복원 가능하다. 방어 효과는 패치 비용 상승이다.
2. **`H_full`도 비밀이 아니다.** 해시 함수와 입력이 모두 번들에 있으므로 공격자는 오프라인으로 동일 해시를 계산할 수 있다. Silent Poisoning은 "탐지 불가능한 오염"이 아니라 "변조 후 재계산·재패치 비용"이다.
3. **live memory tampering은 범위 밖이다.** `n.kc` 캐시, `H` 캐시, `f.dk`를 실행 중에 패치하는 공격은 다루지 않는다.
4. **hot-only/무카오스 함수는 `degrade` 범위 밖이다.** 단일 핫 노드는 rolling fetch가 평문이므로 `H_full` 소비자가 없다. `passive`/`trap`은 `fn.eh`로 커버한다.
5. **bigint/비정수 double/객체 상수는 값 변조를 감지하지 않는다.** 태그만 fold한다.
6. **packed 팔레트/constRecord는 `V2-8c` 선행이다.** 그 전까지 packed hardened의 문자열 표현은 평문 또는 기존 `TAG_BLINDED_STRING` 경로다.
7. **`V2-8d`의 `MUL_I32` 승격은 정적 분석에 의존한다.** `graph/liveness.ts`/def-use가 없으면 `C`가 정적 상수인지 증명할 수 없다.
8. **`V2-8d` v1은 affine `b=0`과 XOR 마스크만 인코딩한다.** `b!=0`, 시프트/회전/AND/OR/비교, 변수×변수, 예외 범위 hot node는 제외한다. 비교에 쓰이는 값은 노드 안 `MOV` 경계에서 디코딩/재인코딩하므로 루프 카운터도 인코딩될 수 있지만, 그만큼 명령이 늘어난다.
9. **`V2-8d` codec edge는 `invertible-dag` 단일 hop으로 강제된다.** 해당 엣지의 엔진 분포 다양성은 줄어든다.
10. **V8 성능은 b-3a에서 측정됐다.** hardened `ns/op`는 thermal on이 개선됐고(§10.1), `_d0.._d3`는 b-3b에서 다시 측정한다. 5% 초과 시 스필오버를 0으로 두는 것은 CI/빌드 상수 결정이다.
11. **`WIRE_VERSION=6`은 구 번들 호환을 깨뜨린다.** `ADR-0009` 원칙에 따른 의도적 단절이다.
12. **`V2-8e` Tier 2는 콜드 노드 진입에서만 시작한다.** `_mf` 초기 프레임은 Tier 1만 건다. 콜드 엔트리 노드는 첫 콜드 전환 전까지 Tier 2 리스가 없다.
13. **Tier 2 리스는 슬롯 0..15 스캔으로 제한된다.** 큰 슬롯 프레임은 앞쪽에 정확 int32 값이 없으면 리스하지 않는다.
14. **Tier 1 후보가 없는 hot node는 `q: []`로 남는다.** hot loop에 quiescent slot이 없으면 디코이가 적용되지 않는다.
15. **hot/cold 아암 분리는 thermal hot engine 전제에 가깝다.** hot engine에 콜드 노드가 섞이면 Tier 2 대신 Tier 0/Tier 1만 적용된다.
16. **f-6의 fast/balanced 바이트 동결은 예약 심볼 슬롯에 의존한다.** `continuation`, entry scratch, resume support 5개는 기능이 꺼져도 arena에서 소비된다. 슬롯을 제거하면 fast/balanced 이름이 바뀌므로 동결을 해제할 때 함께 정리한다.

---

## 17. 구현 순서 체크리스트

### b-1

- [x] `isa/maps.ts`에 `operandPerm`/`buildEngineMaps(options)`; `MERGEABLE`/`mergeSignatureOf`는 `isa/spec.ts`로 이동
- [x] `isa/remap.ts` 오퍼랜드 재배치(원본 버퍼 읽기, 3-사이클 방향 고정)
- [x] `arch/register/operand-words.ts` 아암 조립 시점 오프셋 변환(일반·병합·슈퍼오퍼 공통)
- [x] `mesh/profile.ts` `operandPermutation` 필드/검증
- [x] `pipeline/compile.ts`, `packages/bench/src/run-m33-gates.ts` 옵션 동기화
- [x] `isa-maps.test.ts`, `operand-perm.test.ts`, fast/balanced 동결·hardened 패리티 검증

### b-2

- [x] `isa/dynamic-superops.ts` `128..143` 확장, `template` 필드·고정 id·효과 스텝
- [x] `arch/register/peephole.ts` 3종 콜드 매처(단일 사용·인접·핫 제외·static 우선)
- [x] `arch/register/compiler.ts` `'C'` 상수 인터닝, 비문자열 이름 폴백
- [x] `arch/register/arms.ts` `buildColdSuperopArm`/`readConst`
- [x] `mesh/profile.ts` `coldSuperops` 게이트, `pipeline/register.ts`·`compile.ts` 플러밍
- [x] `cold-superops.test.ts` 단위·차분·packed 검증

### b-3a

- [x] `mesh/partition.ts` `planThermalFunction`(hot 컴포넌트·전용 노드·예산 병합·콜드 균형)
- [x] `graph/partition.ts` `nodeEngines` 배정, `thermalPartition` 옵션
- [x] 카모플라주 스필오버 캡과 try/await 제외
- [x] `mesh/profile.ts` `thermalPartition` 게이트, 파이프라인 플러밍
- [x] `thermal-partition.test.ts`, hardened `ns/op` 측정

### b-3b

- [x] `arch/register/emitter.ts` 엔진별 `_d<engine>` 노드 슬라이스와 동적 엔진 수
- [x] 동일 엔진 `CALL*`/`RET` 내부 처리와 복귀 5조건
- [x] 핸들러·노드풀·파이버·카운터 심볼 전달, split fiber `return 2`
- [x] `dispatcher.ts` `selectDispatcherTopology`/`planDispatchSlices`, hot 엔진 flat 고정
- [x] `MeshProfile.maxEngines`, `mesh/engines.ts` 적응형 엔진 수, `buildEngineMaps(engineCount)`
- [x] `CALL_DIRECT` 엔트리 엔진 친화도
- [x] `dispatcher-slices.test.ts`, `mesh-profile`/`isa-maps` 확장, six-engine packed 실행

### c

**c-1 (완료)**

- [x] `pack/wire.ts` v6, `TAG_PALETTE_STRING`, `NODE_FLAG_*`, 플래그 상수 정의 (`fn.rk`/`fn.eh` 필드 방출은 c-3)
- [x] `runtime/codec/unpack.ts` packed palette/constRecord, `pack/serialize.ts` tag 10, `mesh/profile.ts` `constRecord` 게이트
- [x] `pack`/`wire-vector`/`chaos-wire`/`mesh-profile`/`zero-intrinsic`/size-gate 검증, fast/balanced literal 동결

**c-2 (완료)**

- [x] `mesh/chaos.ts` 2-레인 `(outRoute32, outKey32)`, 마지막 hop `key = R_target ^ targetRoute`
- [x] `isa/remap.ts` Rolling Fetch 마스크, `mesh/rolling.ts` 적격성·`rootKey`·`validateRollingProgram`
- [x] `arch/register/emitter.ts` `fn.rk`/`f.dk`/`r` 프레임 상태와 마스크 디스패치
- [x] `pack/serialize.ts`/`unpack.ts` `FLAG_ROOT_KEY`·`NODE_FLAG_ROLLING`·hop key, frozen 프리셋은 lean 경로 유지
- [x] `runtime/codec/chaos.ts` 2-레인 `_$ch`, `_im`·수동 슬롯 복사(하드닝 경로)
- [x] `entangled-canopy.test.ts`, `chaos-engine` 키 레인, `pack`/`mesh-profile`/`zero-intrinsic`/bench 게이트

**c-3 (완료)**

- [x] `runtime/poisoning.ts` `foldHandlers`/`foldConsts`, `runtime/integrity.ts` `computeNodeKeys`
- [x] `runtime/pool.ts` K 기반 unseal, `arch/register/emitter.ts` `_kf`/`_hf` 캐시와 `dk = H_full ^ fn.rk`
- [x] `fn.rk = R_0 ^ H_full`, `fn.eh` wire(`FLAG_EXPECTED_HASH`), hardened `degrade` 기본
- [x] `degrade` 방출 시점 `o.d`/`fn.eh` 생략, `passive`/`trap` `H_full` 비교
- [x] literal/packed constRecord `{z,m,b}` + `_rc` 지연 디코드/`t` 메모
- [x] `isa/validate.ts` rolling 불변식, `silent-poison.test.ts`, fast/balanced 바이트 동결 확인

### d

- [x] `graph/liveness.ts` — 블록별 `liveIn`/`liveOut`, def-use, 연산 지점 `int32`/상수 팩트
- [x] `graph/loop-domain.ts` — affine `b=0`/XOR 적격성, `CONST`/`MUL_I32`/`MOV` 경계 변환, codec 맵
- [x] `ir/types.ts`/`ir/spec.ts`/`ir/oracle.ts`/`arch/register/emit.ts` `IMUL32`
- [x] `ir/lower/calls.ts` `Math.imul` 표시, `pipeline/compile.ts` compile-stage 치환
- [x] `arms.ts`/`merge.ts`/`superopExpression` `env.imul32`
- [x] `runtime/chaos/invertible.ts` `OP_AFFINE`/`OP_XOR_MASK` 가변 tail, `runtime/codegen/invertible.ts` 동일 파서
- [x] `features/chaos-canopy` domain 계획/codec 부착/`invertible-dag` 강제/fallback
- [x] `encoded-hot-loop.test.ts`, `liveness.test.ts`, `imul32.test.ts`

### e

- [x] `js-ast/context.ts` `readSlot`/`writeSlot`
- [x] `codec/runtime-helpers.ts` `ms/mm/mp/mq`, `_fl(f)`, `_i32`, `_le`
- [x] `wire.ts` `NODE_FLAG_QUIESCENT`, literal `q`/packed wire, `graph/decoy.ts`
- [x] `arch/register/*` hot 원시/콜드 인터셉터 아암, `reversible-fiber.test.ts`, `async-contract`

### f/g

**f-1 ~ f-6 (완료)**

- [x] `features/registry.ts` 프로필→플러그인 매핑과 `RuntimeHooks` seam
- [x] key-blinding: `onRuntimeStart`/`wrapConstEmit`, `_bs`·테이블·팔레트 소유
- [x] integrity-seal: `onFrameValidate`, `_V`/`_vf`·`key-chain`/`poison` 소유
- [x] node-pool: `prepareFrame`/`resolveFrameCode`/`extraFrameProperties`, `_na`/`_nr`/`_ne` 소유
- [x] per-call-lut: `wrapConstRead`/`onFrameEnter`/`onFrameRelease`/`packedFeatures`/`decorateEntry`, `_EK/_PS/_EP/_km/_rv/_ck/_xl` 소유
- [x] handler-mba: `wrapInt32Binary`로 시드별 MBA 소유
- [x] runtime-synthesis: `_sy`·outer interceptor·`synthesisMode` 소유, handler-mba base 공유
- [x] f-1~f-5 default 프리셋 60해시 동결(hardened 포함), core/bench 게이트
- [x] sync-fiber: `DispatcherKernel`/`KernelContribution`, `_fs`·lease·slice·`fiberStats` 소유
- [x] async-hop: `_hr`·`hopStats`·`_sr` 분기 소유, 예약 심볼로 hardened 동결
- [x] f-6 fast/balanced 60해시 동결, hardened 재고정(f-6a) 후 f-6b 동결
- [x] Red-Team harness: `packages/bench/src/redteam/`·`redteam-gate.test.ts`, `reports/v2-8g-redteam.json`

---

## 부록 A. 파일 맵

| 관심사 | 파일 |
| :--- | :--- |
| ISA 맵/순열 | `packages/core/src/isa/maps.ts` |
| 물리 remap | `packages/core/src/isa/remap.ts` |
| 동적/콜드 슈퍼오퍼 | `packages/core/src/isa/dynamic-superops.ts`, `packages/core/src/arch/register/peephole.ts` |
| 아암 | `packages/core/src/arch/register/arms.ts`, `merge.ts`, `dispatcher.ts` |
| 디스패처/엔진 | `packages/core/src/arch/register/emitter.ts` |
| 파티션 | `packages/core/src/graph/partition.ts`, `packages/core/src/mesh/partition.ts`, `regions.ts` |
| 도메인 인코딩 | `packages/core/src/graph/liveness.ts`, `packages/core/src/graph/loop-domain.ts`, `packages/core/src/mesh/edge-codec.ts` |
| 파이버 디코이 | `packages/core/src/graph/decoy.ts`, `packages/core/src/codec/runtime-helpers.ts`, `packages/core/src/js-ast/context.ts` |
| 0-Intrinsic | `packages/core/src/codec/runtime-helpers.ts`, `packages/core/src/pack/blind.ts`, `packages/core/src/runtime/codegen/unpack.ts` |
| Silent Poisoning | `packages/core/src/runtime/poisoning.ts`, `packages/core/src/runtime/pool.ts`, `packages/core/src/runtime/integrity.ts`, `packages/core/src/pack/serialize.ts` |
| 카오스 | `packages/core/src/mesh/chaos.ts`, `packages/core/src/runtime/chaos/invertible.ts` |
| Wire | `packages/core/src/pack/wire.ts`, `packages/core/src/pack/serialize.ts` |
| 프로필 | `packages/core/src/mesh/profile.ts` |
| 파이프라인 | `packages/core/src/pipeline/compile.ts`, `packages/core/src/pipeline/register.ts` |
| 테스트 | `packages/core/test/*`, `packages/bench/test/*` |

## 부록 B. 금지/주의 목록

* `MUL_I32`(`(a*b)|0`)를 도메인 곱셈이나 `Math.imul` lowering에 쓰지 않는다.
* 문자열 디코드에 `H_ch`를 섞지 않는다.
* `H_full`에 런타임 문자열 메모(`t`), `fn.rk`, `fn.eh`를 넣지 않는다.
* `degrade`에서 빌드 중 `o.d`를 지우지 않는다. wire/방출 시점에만 생략한다.
* `CHAOS_JUMP` 티켓 합성에 `H_full`을 참조하지 않는다.
* `NODE_FLAG` 비트를 재정의하지 않는다(16 QUIESCENT, 32 ROLLING).
* `fast`/`balanced`의 프로필 기본값을 b~d 동안 바꾸지 않는다.
* 전체 Vitest 스위트를 한 번에 돌리지 않는다.
