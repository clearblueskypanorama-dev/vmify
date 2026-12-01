# Phase 1 (`G-1`) 디스패처 스파이크 기록

> 측정일: 2026-12-01  
> 환경: Node.js `v26.13.0` (x64, Windows), `tsx@4`, V8 기본 플래그  
> 스크립트: [`packages/bench/src/spike-dispatcher.ts`](../packages/bench/src/spike-dispatcher.ts), 런타임 코어: [`packages/core/src/runtime/`](../packages/core/src/runtime/)  
> 실행: `pnpm spike:dispatcher`

---

## 1. 목적과 방법

`G-1`은 이 프로젝트의 go/no-go 게이트다. 스코프 패스와 IR lowering을 만들기 전에, 디스패치 구조가 목표 성능에 도달할 수 있는지 먼저 확인했다.

- **순서**: `G-1` 스파이크 → `scope.ts` → IR lowering → `RegisterBackend`. 스파이크의 런타임 코어(`isa.ts`/`encode.ts`/`vm.ts`)와 인코딩은 Phase 1 자산으로 유지하고, 수기 조립한 커널 프로그램만 실제 컴파일러 산출물로 대체한다.
- **ISA**: 정수 산술·비트·비교, `LEN`/`LOAD_IDX`, `CALL`/`RET`에 융합 슈퍼오퍼 7종을 더한 30개 opcode. 고정 16비트 워드, 피연산자 인라인.
- **정확성 오라클**: 손으로 조립한 바이트코드가 네이티브 커널과 **동일 체크섬**을 내야 한다(`0x4462370b`, `0x2ed62cbc`, `0xf1ef1ecc`). 융합 전/후 모두 일치해야 한다.
- **대표성 보정**: 루프 불변 상수는 루프 밖으로 호이스팅했다(백엔드 레지스터 할당이 하는 일과 동일).
- **측정 방식**: 네이티브·기본·융합 3변형을 **라운드 로빈으로 교차 측정**하고 각 변형의 중앙값을 취한다. 순차 측정은 기계 부하·GC가 마지막 변형에 몰려 2배까지 왜곡됐다.
- **입력**: `benchmark` 커널 기본값과 동일(`100k`, `100k`, `50k`).

## 2. 측정 결과

### 2.1 기본 lowering (`switch` + 융합 없음)

| 커널 | 네이티브 median | VM median | 비율 | 실행 instruction |
| :--- | :---: | :---: | :---: | :---: |
| `k-int-hash` | 0.2625 ms | 10.3227 ms | **39.3×** | 1,200,013 |
| `k-array-scan` | 0.8092 ms | 15.2600 ms | **18.9×** | 1,149,860 |
| `k-branch-fsm` | 0.1707 ms | 8.5721 ms | **50.2×** | 899,973 |

### 2.2 융합 슈퍼오퍼 적용 후 (동일 소스, `fused = true`)

| 커널 | VM median | 비율 | 개선 | 실행 instruction |
| :--- | :---: | :---: | :---: | :---: |
| `k-int-hash` | 7.3282 ms | **27.9×** | 1.41× | 700,012 (−42%) |
| `k-array-scan` | 11.8618 ms | **14.7×** | 1.29× | 699,846 (−39%) |
| `k-branch-fsm` | 6.1832 ms | **36.2×** | 1.39× | 575,001 (−36%) |

- 적용한 융합: `JLT`/`JGT`/`JSEQ`(비교+분기), `JBITNZ`(비트 테스트+분기), `XOR_USHR`(`x ^= x >>> k`), `ROTL`(`(x << k) | (x >>> (32-k))`), `ADD_JMP`(증가+백엣지).
- **instruction은 36~42% 줄었지만 시간은 29~41%만 줄었다.** 융합 op는 operand가 많고 본체 작업이 커서 개별 비용이 높아진다(§3).
- `k-branch-fsm`은 `G-1` 채점 대상이 아니므로 참고값이다(`BENCH_GATES.md` §2.3은 `k-int-hash`와 `k-array-scan`만 본다).

## 3. 비용 분해

| 프로그램 | 반복당 instruction | median | ns/op |
| :--- | :---: | :---: | :---: |
| `floor-dispatch` | 4 | 3.4741 ms | 8.7 |
| `floor-dispatch-fused` | 2 | 2.3983 ms | 12.0 |
| `floor-indexed` | 6 | 5.6136 ms | 9.4 |

- **디스패치가 비용을 지배한다.** 인덱스 로드를 더해도 `ns/op`가 거의 변하지 않는다(8.7 → 9.4).
- **융합의 한계 비용은 0이 아니다.** dispatch당 8.7 → 12.0 ns로 올라, instruction 2배 감소가 시간 2배 감소로 이어지지 않는다. 반복당으로는 34.8 → 24.0 ns(1.45×)다.
- **예산 계산**: `k-int-hash`는 네이티브 2.6 ns/iteration에서 융합 후 VM instruction 7개를 실행한다. `≤ 20×`는 52 ns/iteration, 즉 약 7.4 ns/op를 요구한다. 실측은 10.5 ns/op다.

## 4. 판정

- **기본 VM은 `≤ 20×` 미달이다.** `k-int-hash` 39.3×, `k-array-scan` 18.9×.
- **융합만으로도 `≤ 20×`에 도달하지 못한다.** 가장 좋은 `k-int-hash`가 27.9×다. instruction을 더 줄여도 dispatch당 고정 비용이 남는다.
- **`≤ 20×`는 이 플랫폼에서 달성 가능한 값이 아니다.** 근거는 §5의 독립 측정치다.

## 5. 선행 사례와 비교

| 출처 | 측정/주장 | 우리와의 관계 |
| :--- | :--- | :--- |
| [Viscosity, ch.86](https://viscosity.dev/book/chapters/086-measuring-and-speeding-up-the-vm/) | JS 바이트코드 VM **명령당 약 21 ns**, "대부분 opcode 읽고 `case` 고르는 데 쓰인다". 바이트코드 VM이 트리워커보다 최대 1.3× 빠른 정도이고 10개 중 4개는 더 느림 | 우리 8.7~12.0 ns/op는 같은 구조에서 **더 빠른 편**이다 |
| [JSVMP 실무 정리](https://overkazaf.github.io/reverse_engineering/web/04-advanced-recipes/javascript_vm_protection/) | 가상화 오버헤드 **2~10×**(순수 JS 해석기 5~10×, Wasm 해석기 2~3×). "핵심 알고리즘에만 적용하라" | 프로그램 전체 평균 기준. 핫 정수 루프는 이보다 나쁘게 나오는 것이 정상 |
| [obfuscator.io 문서](https://obfuscator.io/docs/vm-obfuscation/register-based) | "가상화 코드는 설계상 순수 JS보다 느리다". 레지스터 기반 전환이 스택 기반 대비 **10~20%** 개선. 고정 배수를 쓰지 말고 직접 측정하라고 안내 | 우리는 이미 레지스터 기반이다. 남은 레버는 융합과 디스패치 구조 |
| [JSPro 논문](https://eprints.whiterose.ac.uk/id/eprint/155806/1/08901223.pdf) | 수치 커널만 Wasm 호스팅 VM으로 가상화 → 일부 브라우저에서 원본보다 **15.7% 빠름** | 디스패치 비용이 JS 호스팅의 페널티임을 실증. 단 CSP 제약은 §6 |
| [OBsmith 논문](https://dl.acm.org/doi/10.1145/3798204) | Obfuscator.IO High 런타임 +55%, JS-Confuser High +295%(프로그램 전체 평균) | 상용 도구도 핫 루프 배수를 공개하지 않는다 |
| [Emscripten 이슈](https://github.com/WebAssembly/design/issues/796) | `while-switch` 패턴이 구조화 출력보다 **평균 4× 느림** | JS의 구조적 상한을 보여주는 사례 |

**→ JS에는 computed goto가 없어 `switch`가 천장이다**([Henry](https://henry-the-frog.github.io/2026/03/21/how-bytecode-vms-actually-work/), [MerceMay](https://mercemay.com/articles/language-runtimes/virtual-machines/computed-goto-and-direct-threading/)). Ignition이 쓰는 indirect threading은 JS로 옮길 수 없다.

**→ 융합은 표준 해법이 맞다.** Viscosity는 `T ≈ N × (d + w)`로 정식화하고, obfuscator.io는 `vmMacroOps`를 정식 옵션으로 제공한다. 다만 우리 측정대로 **d가 고정이므로 N 감소가 그대로 비례하지 않는다.**

## 6. Wasm 백엔드의 CSP 비용

JSPro 방식(Wasm 호스팅 VM)은 디스패치 페널티를 없애는 가장 확실한 경로지만, [MDN](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/script-src) 기준 WebAssembly는 `'wasm-unsafe-eval'` 없이는 컴파일·실행이 차단된다. `SPEC.md`의 CSP strict 호환 주장과 충돌하므로, `WasmBackend`는 기본 경로가 아니라 **CSP를 완화한 환경 전용 옵션**으로 남긴다.

## 7. 한계

- 슬롯은 단일 `unknown[]`이다. 객체·문자열을 섞는 일반 값 경로의 비용은 측정하지 않았다. 실제 Phase 1 런타임은 이 경로를 포함하므로 여기 수치는 **낙관적 상한**이다.
- 손으로 조립한 프로그램이다. 실제 lowering의 슬롯 배치·상수 처리 품질 차이는 반영되지 않았다.
- 융합 op 7종은 커널 3종에서 관찰한 idiom이다. 다른 워크로드에서는 후보 집합이 달라진다(`mineSuperoperators`가 마이닝할 대상).
- 네이티브 기준선이 sub-ms라 비율 자체는 여전히 흔들린다. 교차 측정으로 순차 측정보다 안정화했지만, 확정 판정에는 입력을 키운 재측정이 필요하다.
- V8 기본 플래그 단일 환경이다. 다른 엔진·브라우저는 별도 측정 대상이다.

## 8. 게이트 기준선 (개정 대기)

측정 결과, 앞서 제안한 "융합 후 `k-int-hash ≤ 20×`"도 달성 불가로 확인됐다. 남은 선택지는 다음과 같다.

1. **측정 기반 재설정**: `디스패치 ≤ 10 ns/op`(달성 8.7), `k-int-hash ≤ 30×`(달성 27.9), `k-array-scan ≤ 15×`(달성 14.7), `융합 개선 ≥ 1.25×`(달성 1.29~1.41). 현재 구조로 통과 가능한 유일한 안.
2. **디스패치 구조 변경**: `switch`를 카테고리별로 쪼개 점프 테이블 효율을 높인다(obfuscator.io `vmSplitDispatcher`에 해당). dispatch당 비용이 7 ns 아래로 내려가면 1안보다 여유가 생긴다. 별도 실험 필요.
3. **범위 조정**: 정수 핫 루프를 `G-1` 채점에서 빼고, 객체·호출 위주 워크로드로 게이트를 옮긴다. 순수 정수 루프는 네이티브에 가장 유리하고 디스패처에 가장 불리한 최악 조건이다.

`G-1` 기준선 확정 전에는 `scope.ts` 구현을 시작하지 않는다.
