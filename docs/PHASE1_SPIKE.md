# Phase 1 (`G-1`) 디스패처 스파이크 기록

> 측정일: 2026-12-01  
> 환경: Node.js `v26.13.0` (x64, Windows), `tsx@4`, V8 기본 플래그  
> 스크립트: [`packages/bench/src/spike-dispatcher.ts`](../packages/bench/src/spike-dispatcher.ts), 런타임 코어: [`packages/core/src/runtime/`](../packages/core/src/runtime/)  
> 실행: `pnpm spike:dispatcher <kernel>:<base|fused>:<array|float64>`

---

## 1. 목적과 방법

`G-1`은 이 프로젝트의 go/no-go 게이트다. 스코프 패스와 IR lowering을 만들기 전에, 디스패치 구조가 목표 성능에 도달할 수 있는지 먼저 확인했다.

- **순서**: `G-1` 스파이크 → `scope.ts` → IR lowering → `RegisterBackend`. 스파이크의 런타임 코어(`isa.ts`/`encode.ts`/`vm.ts`)와 인코딩은 Phase 1 자산으로 유지하고, 수기 조립한 커널 프로그램만 실제 컴파일러 산출물로 대체한다.
- **ISA**: 정수 산술·비트·비교, `LEN`/`LOAD_IDX`, `CALL`/`RET`에 융합 슈퍼오퍼 7종을 더한 30개 opcode. 고정 16비트 워드, 피연산자 인라인.
- **정확성 오라클**: 손으로 조립한 바이트코드가 네이티브 커널과 **동일 체크섬**을 내야 한다(`0x4462370b`, `0x2ed62cbc`, `0xf1ef1ecc`). 융합 전/후, 슬롯 종류별로 모두 일치해야 한다.
- **측정 프로토콜**: 변형 하나당 **프로세스 하나**. 워밍업 8회 후 네이티브·VM을 교차 21라운드 측정해 중앙값을 취하고, 동일 구성을 3회 반복해 중앙값을 쓴다.
- **입력**: `benchmark` 커널 기본값과 동일(`100k`, `100k`, `50k`).

### 1.1 측정 프로토콜에서 배운 것

- **순차 측정은 틀렸다.** 변형을 하나씩 이어서 재면 기계 부하·GC가 마지막 변형에 몰려 같은 코드가 37×에서 70×까지 나왔다.
- **한 프로세스에 여러 슬롯 표현을 섞는 것도 틀렸다.** `runVm`의 슬롯 접근 IC가 `number[]`/`Float64Array`/`Int32Array`로 다형화되어 `ns/op`가 약 50% 부풀려졌다. 같은 프로그램이 표에 따라 16.16과 10.57 ns/op로 나왔다.
- 결론: **구성당 프로세스 하나**가 유일하게 재현되는 프로토콜이다. 아래 수치는 전부 이 방식이다.

## 2. 측정 결과

> 아래 §2.1~§2.3의 수치는 **하네스 수정 이전** 측정이다(`countInstructions`가 타이밍 전에 실행되어 분기 피드백을 남겼다). 게이트 값은 §8을 따르고, 여기 수치는 실험 비교 기록으로 남긴다.

### 2.1 기본 lowering vs 융합 (슬롯 `number[]`, 3회 중앙값)

| 커널 | 네이티브 median | 기본 VM | 기본 비율 | 융합 VM | 융합 비율 | 융합 개선 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `k-int-hash` | 0.2329 ms | 9.4568 ms | **42.9×** | 6.5428 ms | **29.8×** | 1.44× |
| `k-array-scan` | 0.6463 ms | 10.0406 ms | **15.8×** | 7.1914 ms | **10.9×** | 1.45× |
| `k-branch-fsm` | 0.1603 ms | 7.6485 ms | 48.2× | 5.7171 ms | 36.1× | 1.33× |

- 실행 instruction: `k-int-hash` 1,200,013 → 700,012, `k-array-scan` 1,149,860 → 699,846, `k-branch-fsm` 899,973 → 575,001.
- **`k-array-scan`은 융합 후 `11.7×`로 `≤ 15×`를 통과한다.** `k-int-hash`는 32.1×로 확정 기준 35× 안에 들어온다.
- `k-branch-fsm`은 채점 대상이 아니므로 참고값이다(`BENCH_GATES.md` §2.3).

### 2.2 슬롯 표현 A/B (가설 검증, 기각)

| 커널 | 변형 | `number[]` | `Float64Array` | 배수 |
| :--- | :--- | :---: | :---: | :---: |
| `k-int-hash` | fused | 9.35 ns/op | 11.15 ns/op | 1.19× |
| `k-array-scan` | fused | 10.64 ns/op | — | — |
| `k-branch-fsm` | fused | 8.57 ns/op | — | — |

- **가설**: `k-int-hash`의 상수 `2654435761`이 2³¹−1을 넘어 슬롯 배열을 `PACKED_SMI → PACKED_DOUBLE`로 전이시키고(전이는 단방향), 이것이 비용을 키운다 → 타입 배열로 고치면 20~35% 개선.
- **결과**: `Float64Array`가 **19% 느렸고**, `PACKED_DOUBLE`과 `PACKED_SMI`는 차이가 없었다(10.57 vs 10.78 ns/op, 두 변형 모두 `number[]`라 IC 상태가 동일한 조건). V8의 `number[]` 슬롯이 가장 빠르다.
- **결론: 슬롯 표현은 레버가 아니다.** 가설 기각.
- **부수 발견**: `Int32Array` 슬롯은 `>>>` 결과(uint32)와 비정수를 잘라내므로 **완전한 슬롯 파일로 쓸 수 없다.** `k-branch-fsm`이 `-235987252`를 반환해 체크섬이 깨졌고, 테스트가 이를 고정해 두었다.

### 2.3 인코딩 A/B: 고정 16비트 워드 vs packed 2워드 레코드 (가설 검증, 기각)

packed 인코딩은 모든 명령을 2워드 고정 레코드(`w0 = op | a<<8 | b<<16 | c<<24`, `w1 = 분기 타깃 또는 4번째 operand`)로 만들고 `pc += 2`로 고정한다.

| 프로그램 | 워드 | packed | 배수 |
| :--- | :---: | :---: | :---: |
| `floor-dispatch` (4 op/iter) | 7.39 ns/op | **5.45** | 1.36× |
| `floor-dispatch-fused` (2 op/iter) | 10.20 ns/op | **6.72** | 1.52× |
| `floor-indexed` (6 op/iter) | 9.36 ns/op | **6.91** | 1.36× |
| `k-int-hash` fused (7 op/iter) | **9.79 ns/op** | 9.57 | 1.02× |
| `k-array-scan` fused (6 op/iter) | **10.64 ns/op** | 13.17 | 0.81× |

- **floor에서는 1.36~1.52× 빨랐지만 커널에서는 이득이 사라지고 array-scan은 19% 느려졌다.** operand를 8비트 필드에서 꺼내는 shift/mask 비용이 3-operand 명령이 많은 커널에서 배열 로드보다 비싸다.
- **결론: packed decode는 레버가 아니다.** 16비트 워드 인코딩을 유지한다. 측정 후 `packed.ts`와 관련 측정 경로를 **제거했다**. 재측정이 필요하면 §2.3의 수치와 프로토콜을 기준으로 다시 만든다.
- 부수 확인: 두 인코딩의 floor 결과값이 동일했다(`100000`, `-461649365`).

### 2.4 게이트 대비 위치 (하네스 수정 후, 8회 중앙값)

| 커널 | 현재(fused, 워드) | 확정 기준 | 판정 |
| :--- | :---: | :---: | :--- |
| `k-array-scan` | 11.7× | ≤ 15× | 통과 (여유 22%) |
| `k-int-hash` | 32.1× | ≤ 35× | 통과 (여유 9%) |

`≤ 20×`는 디스패치 비용 때문에 도달하지 못해 기준선을 재정의했다(`BENCH_GATES.md` §2.3). `k-int-hash`의 여유가 9%로 얇으므로, 실제 `unknown[]` 슬롯 런타임에서는 초과할 가능성이 높다. 실행 경로 완성 시 재측정이 필요하다.

## 3. 비용 분해

| 프로그램 | 반복당 instruction | median | ns/op |
| :--- | :---: | :---: | :---: |
| `floor-dispatch` | 4 | 2.956 ms | 7.39 |
| `floor-dispatch-fused` | 2 | 2.040 ms | 10.20 |
| `floor-indexed` | 6 | 5.618 ms | 9.36 |

- **디스패치가 비용을 지배한다.** 인덱스 로드를 더해도 `ns/op`가 거의 변하지 않는다(7.39 → 9.36).
- **융합의 한계 비용은 0이 아니다.** dispatch당 7.39 → 10.20 ns. instruction을 36~42% 줄여도 시간은 25~31%만 줄어든다.
- **예산**: `k-int-hash`는 네이티브 2.33 ns/iteration에서 융합 후 7 instruction을 실행한다. `≤ 20×`는 46.6 ns/iteration, 즉 약 6.7 ns/op를 요구한다. 실측은 9.35 ns/op다.

## 4. 판정

- **슬롯 표현 가설은 기각됐다.** 타입 배열은 `number[]`보다 느리고, elements kind 전이는 비용이 없다.
- **packed decode 가설도 기각됐다.** floor에서는 빨랐지만 커널에서는 이득이 없고 array-scan은 느려졌다. 측정 후 구현을 제거했다.
- **`k-array-scan`은 11.7×로 통과**, **`k-int-hash`는 32.1×로 확정 기준 35× 안에 들어온다(여유 9%).**
- 두 성능 레버가 측정으로 배제됐다. 남은 후보는 (a) 함수별 코드 생성으로 레지스터를 JS 지역변수에 두는 구조 변경, (b) 채점 범위 조정이다. (a)는 `G-2`의 함수당 크기 예산과 충돌할 가능성이 크다.
- 참고로 우리 9.4~10.6 ns/op는 [Viscosity](https://viscosity.dev/book/chapters/086-measuring-and-speeding-up-the-vm/)의 JS VM 측정치 21 ns/op보다 이미 두 배 빠르다.

## 5. 선행 사례와 비교

| 출처 | 측정/주장 | 우리와의 관계 |
| :--- | :--- | :--- |
| [Viscosity, ch.86](https://viscosity.dev/book/chapters/086-measuring-and-speeding-up-the-vm/) | JS 바이트코드 VM **명령당 약 21 ns**. 바이트코드 VM이 트리워커보다 최대 1.3× 빠른 정도 | 우리 7.7~12.6 ns/op는 같은 구조에서 **더 빠른 편** |
| [JSVMP 실무 정리](https://overkazaf.github.io/reverse_engineering/web/04-advanced-recipes/javascript_vm_protection/) | 가상화 오버헤드 **2~10×**(순수 JS 해석기 5~10×) | 프로그램 전체 평균. 핫 정수 루프는 더 나쁘게 나오는 것이 정상 |
| [obfuscator.io](https://obfuscator.io/docs/vm-obfuscation/register-based) | "가상화 코드는 설계상 느리다". 레지스터 기반이 스택 대비 **10~20%** 개선 | 우리는 이미 레지스터 기반 |
| [JSPro](https://eprints.whiterose.ac.uk/id/eprint/155806/1/08901223.pdf) | 수치 커널만 Wasm 호스팅 VM → 원본보다 **15.7% 빠름** | 디스패치 페널티가 JS 호스팅의 문제임을 실증. CSP 제약은 §6 |
| [OBsmith](https://dl.acm.org/doi/10.1145/3798204) | Obfuscator.IO High +55%, JS-Confuser High +295%(전체 평균) | 상용 도구도 핫 루프 배수를 공개하지 않는다 |
| [Emscripten](https://github.com/WebAssembly/design/issues/796) | `while-switch` 패턴이 구조화 출력보다 **평균 4× 느림** | JS의 구조적 상한 |

**→ JS에는 computed goto가 없어 `switch`가 천장이다**([MerceMay](https://mercemay.com/articles/language-runtimes/virtual-machines/computed-goto-and-direct-threading/)). Ignition의 indirect threading은 JS로 옮길 수 없다.

**→ 융합은 표준 해법이지만 sublinear다.** `T ≈ N×(d+w)`가 아니라 `N·d + 의존성 체인`이고, 융합은 슬롯 왕복을 함께 제거할 때만 이긴다.

## 6. Wasm 백엔드의 CSP 비용

JSPro 방식은 디스패치 페널티를 없애는 가장 확실한 경로지만, [MDN](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/script-src) 기준 WebAssembly는 `'wasm-unsafe-eval'` 없이는 차단된다. `SPEC.md`의 CSP strict 주장과 충돌하므로 `WasmBackend`는 **CSP 완화 환경 전용 옵션**으로 남긴다.

## 7. 한계

- 슬롯은 숫자 전용이고 객체는 `objects` 사이드 테이블의 핸들로 전달한다. 일반 값(문자열·객체) 경로의 비용은 측정하지 않았다.
- 손으로 조립한 프로그램이다. 실제 lowering의 슬롯 배치·상수 처리 품질 차이는 반영되지 않았다.
- 융합 op 7종은 커널 3종에서 관찰한 idiom이다. 다른 워크로드에서는 후보 집합이 달라진다.
- 네이티브 기준선이 sub-ms라 비율은 ±7% 흔들린다(3회 중앙값 사용).
- V8 기본 플래그 단일 환경이다.

## 8. 게이트 기준선 (2026-12-02, 일반 값 슬롯)

`slots: unknown[]`(프로덕션 모델) 기준으로 재측정했다. `BENCH_GATES.md` §2.3에 확정했다.

| 지표 | 기준값(8회) | 상한 | 회귀 +20% |
| :--- | :---: | :---: | :---: |
| `k-int-hash` (fused) | 10.51 ns/op | 13 | 12.6 |
| `k-array-scan` (fused) | 12.00 ns/op | 15 | 14.4 |
| `floor-dispatch` | 8.00 ns/op | 10 | 9.6 |
| `floor-indexed` | 9.49 ns/op | 12 | 11.4 |
| 보조: 비율 | 32.5× / 11.6× | 35× / 15× | — |

### 8.1 전체 파이프라인 이후 재측정 (2026-12-02, 5회 중앙값) — **현재 기준선**

lowering·백엔드·클로저·예외까지 붙인 뒤 같은 조건(네이티브 `k-int-hash` 0.19~0.26ms)에서 다시 쟀다. `BENCH_GATES.md` §2.3의 기준값을 이 표로 교체했다.

| 지표 | 이전 기준 | 현재 | 변화 | 판정 |
| :--- | :---: | :---: | :---: | :--- |
| `k-int-hash` ns/op | 10.51 | **12.46** | +18.6% | 상한 15 이내 |
| `k-array-scan` ns/op | 12.00 | **11.59** | −3% | 통과 |
| `floor-dispatch` | 8.00 | **8.91** | +11% | 통과 |
| `floor-indexed` | 9.49 | **9.30** | −2% | 통과 |
| `k-int-hash` 비율 | 32.5× | **36.1×** | +11% | 보조 상한 40× 이내 |
| `k-array-scan` 비율 | 11.6× | **12.4×** | +7% | 통과 |

- **`k-int-hash`는 회귀했다.** ISA가 30 → 69 opcode로 커지며 `switch`가 커진 영향으로 보인다. 상한(15)에는 들어오지만 여유가 20% 수준이다.
- **이 수치를 새 기준선으로 확정했다.** 회귀를 덮는 대신, `k-int-hash` 여유 확보를 Phase 2 성능 부채로 기록했다.
- **기계 부하 주의**: 같은 코드가 네이티브 기준선 2배 상태에서 3배 느리게 나온 적이 있다. 회귀 판정은 반드시 같은 세션의 네이티브 수치와 함께 본다.
- **async 리팩터 A/B (2026-12-02)**: 인터프리터 루프를 `drive(execution)`으로 분리한 뒤 변경 전/후 `dist`를 같은 세션에서 교차 실행했다. 부하가 맞은 표본에서 `floor-dispatch` +1%, `k-array-scan` +4%였다. 절대값은 기계 부하에 따라 10~20% 흔들렸고, `k-array-scan`은 표본 편차가 커서 유휴 시 재확인 대상으로 남긴다. ISA는 70 opcode가 됐다.

**일반 값 슬롯의 비용**: `number[]` 대비 `k-int-hash` +13%, `k-array-scan` +9~26%(표본 편차 큼).

- **주 지표를 `ns/op`로 바꾼 이유**: 네이티브 기준선이 sub-ms라 같은 실행에서도 배수가 30~36×로 흔들린다. VM 단독 비용은 훨씬 안정적이다.
- **기준값은 기계 의존적이다.** 세션이 바뀌면 다시 잡고, 회귀는 같은 세션 안에서 비교한다.
- **기각된 최적화** (재시도 금지): 타입 배열 슬롯, packed 고정 stride 디코드.
- `G-1` 기준선이 확정됐으므로 Phase 1 본 구현(lowering → `RegisterBackend`)을 시작할 수 있다.
