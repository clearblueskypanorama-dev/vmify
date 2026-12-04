# `vmify` v2 Architecture & SOLID Refactoring Handoff

- **작성일**: 2026-12-04
- **기준 코드베이스**: `vmify` Phase 4 종결 상태 (`M4.6`, Wire v5)
- **목표**: SOLID 원칙에 입각한 모듈화·체계화를 통해 유지보수성과 디버깅 용이성을 극대화하고, 다양한 동적 VM 프리셋·이종 ISA 백엔드·커스텀 난독화 파이프라인을 무결하게 조합·확장할 수 있는 v2 아키텍처로 전환한다. (향후 Rust 포팅 친화적 데이터 지향 설계 포함)

---

## 1. 확정된 아키텍처 의사결정 (Architectural Decisions)

| 항목 | 결정 내용 | 설계 반영 요약 |
| :--- | :--- | :--- |
| **AD-1. 인메모리 VM의 역할** | **Canonical IR 오라클화 (Option A)** | 56.7KB의 비대한 `runtime/vm.ts`에서 물리 오피코드 역변환·실링·카오스·파이버·Per-call LUT를 모두 제거하고, 순수 `Canonical ModuleIR`만 직접 실행하는 경량 디버깅/테스트 오라클(`ir/oracle.ts`)로 축소한다. |
| **AD-2. 다중 ISA 백엔드** | **이종 아키텍처 플러그인 경계 개방 (Option A)** | 노드 외부 통신 규약(`FrameAbi`: `slots`, `cells`, `env`)과 노드 내부 실행 모델(`VmArchitecturePlugin`)을 분리한다. 기본은 `RegisterArch`를 쓰되, 향후 `StackArch`, `SubleqArch` 등 이종 ISA를 동일 함수/번들 내에서도 리전 단위로 혼용 가능하게 열어둔다. |
| **AD-3. 런타임 코드 생성** | **위생적 경량 `JsAst` 빌더 도입 (Option A)** | 문자열 템플릿 연결(`runtime/emit/*`)을 폐기하고, 대수적 타입(`JsStmt` / `JsExpr`) + `SymId` 심볼 아레나 + 자동 도달성 기반 `HelperGraph`를 도입한다. 식별자 충돌과 연산자 우선순위 버그를 원천 차단하며 Rust `enum`으로 1:1 이식 가능하게 한다. |
| **AD-4. 파이프라인 개방성** | **완전 개방형 Plugin API + 선언적 Preset 레시피 (Option A ⊃ B)** | 모든 난독화·하드닝 기능을 수직 슬라이스 `FeaturePlugin`으로 캡슐화하여 외부에서도 커스텀 패스를 주입할 수 있게 개방하고, 내장 프리셋(`fast`/`balanced`/`hardened`/동적 시드 프리셋)은 이 플러그인들의 조합 레시피로 정의한다. |
| **AD-5. 하위 호환성** | **하위 호환 제약 없음 (Clean v2)** | 기존 `PreparedModule` 스키마(v2)나 Wire 포맷(v5), 내부 인터페이스에 얽매이지 않고 가장 정합성 높은 구조로 재정의한다. |

---

## 2. 현행 코드베이스(`M4.6`) 정밀 진단: 발견된 버그 및 구조적 병목

리팩터링 과정에서 반드시 해소해야 할 현행 코드의 실제 결함과 구조적 안티패턴 목록이다. 로컬 작업 시 회귀 테스트 케이스로 즉시 추가하는 것을 권장한다.

### 2.1 즉시 검증이 필요한 실제 버그 (Bugs Found)

1. **`[Critical]` `hardened` + `perCallDecode: true` 조합 시 상수/전역 참조 파손**
   - **위치**: `packages/core/src/runtime/emit/merge.ts` (`mergedExpression`), `runtime/emit.ts` (`collectEngineCases`)
   - **원인**: `emit/cases.ts`는 `perCall` 활성 시 상수 접근을 `_ck(f, idx)`로 감싸지만, `merge.ts`는 `perCall` 인자를 받지 않아 `W,C` 시그니처(`CONST`, `LOAD_GLOBAL`, `TYPEOF_GLOBAL`) 병합 시 무조건 평문 `k[_a]`를 방출한다.
   - **증상**: 같은 엔진에서 `CONST`/`LOAD_GLOBAL`/`TYPEOF_GLOBAL` 중 2개 이상이 사용되어 병합 핸들러로 묶이면, 복호화된 문자열 대신 `{ z: 1, m, b }` 마스킹 객체가 그대로 반환되어 `ReferenceError("[object Object] is not defined")` 발생 또는 상수 오염이 일어난다.

2. **`[Critical]` 파괴적 프레임 정리 헬퍼(`_re` vs `_xr`) 충돌 및 예외 시 Epoch/메모리 누수**
   - **위치**: `runtime/emit/pool.ts`(`_re`), `emit/percall.ts`(`_xr`), `emit/frame.ts`, `emit/prelude.ts`
   - **원인**: `NodePool` 해제 함수 `_re(fs)`와 `PerCall` 해제 함수 `_xr(fs)`가 둘 다 `while (fs.length > 0) fs.pop()`으로 배열을 파괴적으로 비운다.
   - **증상**:
     - `emitEntryPoint` 및 `_cc` 클로저의 `catch (e) { _re(ex.fs); _xr(ex.fs); throw e; }`에서 `_re`가 먼저 `ex.fs`를 비워버려 **`_xr`이 절대 실행되지 않는다** (`_dr` 내부 `try/catch`가 생략되는 `hasHandlers === false` 함수에서 예외 발생 시 `EpochState.refCount` 및 LUT 영구 누수).
     - `emitAsyncSupport`(`frame.ts` 172, 180, 189행)의 `hasNodePool === true` 분기는 `release(...)` 대신 `_re(...)`만 하드코딩하여 비동기 예외 시 `_xr` 호출이 통째로 빠져 있다.
     - `seal: false, perCallDecode: true`(`hasNodePool === false`) 조합에서는 엔트리와 `_cc`에 `try/catch` 자체가 생성되지 않아 예외 시 `_xr`이 호출되지 않는다.

3. **`[High]` 기본 모드(`mode: 'selective'`)에서 동적 슈퍼오퍼 강제 비활성화 및 불필요한 팩토리 재실행**
   - **위치**: `prepared.ts` (`synthesizeFromIR`, `mergeSelectivePrograms`), `frontend/selector.ts`
   - **원인**: `"use vmify"` 타깃들을 개별 문자열 래퍼(`__vmify_factory`)로 잘라 각각 컴파일한 뒤 사후 병합(`relocateFunctionIds`)하는 구조 때문에 임시 슈퍼오퍼 ID(`128..135`) 충돌을 피하려고 `const selectiveProfile = { ...profile, dynamicSuperops: false }`로 M3.3 최적화를 강제로 끄고 있다.
   - **부작용**: 기명 함수 표현식(`const fn = function self() { "use vmify"; ... }`)은 외부 캡처가 전혀 없어도 팩토리 스코프 안에서 자기 이름 셀(`self`)을 캡처한 것으로 판정(`capturedSlots.length > 0` → `viaFactory: true`)되어, 호출할 때마다 VM 팩토리를 매번 재실행해 새 클로저를 찍어낸다.

4. **`[Medium]` 정적/동적 슈퍼오퍼 3중 중복 및 `IrOp` 완전성 누락**
   - **위치**: `backends/superops.ts`, `backends/dynamic-superops.ts`, `backends/emit-blocks.ts`, `ir/types.ts`
   - **원인**:
     - 정적 슈퍼오퍼 패턴이 `mineRegisterSuperoperators`, `emitBlockWithSuperops`, `reservedTail` 세 곳에 중복 하드코딩되어 있으며, `mineRegisterSuperoperators`의 `ROTL` 판정은 시프트 상수 합(`k1 + k2 === 32`)을 확인하지 않아 실제 방출과 어긋난다.
     - `ir/types.ts`에 정의된 `INSTANCEOF`, `GET_KEYS`, `NEW_TARGET`이 `emit-blocks.ts`에는 구현되어 있지 않으며 `default: throw`가 `never` 타입 검사를 가리고 있다.
     - `pipeline.ts` 365행과 `mesh/chaos.ts` 258/287행에 `engine === 4`가 하드코딩되어 있어 `supportsEntanglement: true`인 신규 카오스 엔진을 추가해도 경계 납치 커밋이 동작하지 않는다.

---

### 2.2 구조적 병목 요약 (SOLID 위반 지점)

- **수평 계층 분할로 인한 산탄총 수술 (SRP/OCP 위반)**: 기능 하나(예: `keyBlinding`, `perCall`, `chaos`, `superops`)가 `isa/`, `backends/`, `mesh/`, `pack/`, `runtime/`, `runtime/emit/` 4~6개 디렉터리에 쪼개져 대칭 중복되어 있다.
- **어셈블 후 엣지 결정으로 인한 2-Pass 재어셈블 복잡도**: `compileMeshModule`이 바이트코드 어셈블 완료 후(`Pass A`) 카오스 엣지를 계획하고, 납치 확정 시 다시 IR로 돌아가 명령어를 지우고 재어셈블(`Pass B`)하며 인덱스(`rebaseSites`)를 수동 보정한다.
- **수동 피처 플래그(`runtime/features.ts`)와 문자열 템플릿 결합**: 런타임 헬퍼 의존성을 `detectRuntimeFeatures`가 수동 부울식으로 역추적하며, `_u`, `_mf`, `_cp`, `s`, `c`, `pc` 같은 암묵적 변수명 계약에 의존한다.
- **코어 로직 다중 중복**: 오피코드 시맨틱(5곳), Base64/XOR/UTF16/WTF8 디코더(4곳), `INV-C1` FNV-1a 다이제스트 체인(3곳)이 각각 인메모리 TS와 방출 문자열로 중복 구현되어 있다.

---

## 3. `vmify` v2 목표 아키텍처 (Target Architecture)

클래스 상속이나 전역 가변 상태를 배제하고, 향후 Rust 이식에 직결되는 **불변 대수적 데이터 타입(ADT) + 단방향 그래프 파이프라인 + 수직 플러그인(Trait 스타일 인터페이스)** 구조로 재설계한다.

### 3.1 전체 컴파일 & 합성 파이프라인 (1-Pass Unidirectional Flow)

```text
[JS Source]
    │
    ▼  Stage 0: Unified Frontend (`frontend/` + `ir/lower/`)
[Canonical ModuleIR]  ───▶ (디버깅/검증 시 `ir/oracle.ts`로 직접 실행해 프론트엔드 무결성 즉시 판별)
    │  • full / selective 모두 단일 ModuleIR(다중 엔트리 테이블 보유)로 통합 Lowering
    │  • JSON 직렬화 가능한 `PreparedModule` (v3) 경계
    │
    ▼  Stage 1: Graph Partition & Entanglement (`graph/` + Graph FeaturePlugins)
[MeshModuleGraph]
    │  • 함수를 RegionIR(노드)과 명시적 MeshEdge(간선) 그래프로 분할
    │  • 어셈블 *이전*에 아키타입/아키텍처 배정, Chaos 홉 시퀀스 선택,
    │    Cold 경계 순수 연산 납치(RegionIR에서 op 제거 + Edge에 부착)를 1-Pass로 확정!
    │
    ▼  Stage 2: Architecture Lowering (`arch/*` + Artifact FeaturePlugins)
[BundleArtifact]
    │  • 각 RegionIR을 담당 `VmArchitecturePlugin`(Register, Stack 등)이 컴파일 & 자체 검증
    │  • π_k 슬롯 치환, 아키텍처별 ISA 치환, 상수 블라인딩, 코드 실링, INV-C1 다이제스트 확정
    │
    ▼  Stage 3: Codec & Hygienic JS AST Synthesis (`codec/` + `js-ast/` + RuntimeHooks)
[JsAst Program] ──▶ (AST 변이 패스: 심볼 셔플, MBA, 상수/식 난독화) ──▶ [Printer] ──▶ [Output JS]
```

### 3.2 v2 디렉터리 레이아웃 (`packages/core/src/`)

```text
packages/core/src/
├── index.ts                      # 공개 API (obfuscate, prepareIR, synthesizeFromIR, createPipeline)
├── frontend/
│   ├── scope.ts                  # oxc-parser AST 스코프·바인딩·캡처 그래프 분석
│   ├── selector.ts               # "use vmify" 타겟 탐색 및 외부 env 브릿지 바인딩 추출
│   └── stub-emitter.ts           # selective 모드 호스트 스텁 생성 (JsAst 기반 위생적 생성)
├── ir/
│   ├── types.ts                  # Canonical ModuleIR, FunctionIR, BasicBlock, EntryPoint
│   ├── spec.ts                   # [신설] IrOp 단일 정본 메타데이터 표 (읽기/쓰기 슬롯, 순수성, 아키타입)
│   ├── loops.ts                  # 자연 루프 깊이 및 SCC 분석
│   ├── lower/                    # AST → 단일 통합 ModuleIR Lowering (full/selective 공용)
│   └── oracle.ts                 # [신설/축소] 순수 Canonical ModuleIR 인터프리터 (구 vm.ts 대체)
├── graph/
│   ├── types.ts                  # MeshModuleGraph, RegionNode, MeshEdge, HijackedOp
│   └── partition.ts              # 루프/예외/await 안전 리전 분할기
├── js-ast/
│   ├── nodes.ts                  # SymId, JsExpr, JsStmt 대수적 노드 및 팩토리
│   ├── precedence.ts             # JS 연산자 우선순위 표 (자동 괄호 삽입 보장)
│   ├── hygiene.ts                # SymbolArena (충돌 없는 식별자 생성 및 시드 기반 이름 셔플)
│   ├── context.ts                # RuntimeBuildContext (HelperGraph 자동 트리셰이킹, Intrinsic 캡처)
│   └── printer.ts                # JsStmt[] → JS 문자열 직렬화
├── codec/
│   ├── bytes.ts                  # ByteWriter / ByteReader (varint, u32, f64, utf16)
│   ├── primitives.ts             # 빌드 타임 lzss, xorshift32, base64, fnv1a
│   └── runtime-helpers.ts        # [통합] 런타임 공유 마이크로 헬퍼 정의 (디코더/해시 중복 제거)
├── pipeline/
│   ├── types.ts                  # VmArchitecturePlugin, FeaturePlugin, RuntimeHooks, FrameAbi
│   ├── lifecycle.ts              # 비파괴적 단일 루프 Frame 수명주기 오케스트레이터 (_re/_xr 충돌 제거)
│   ├── runner.ts                 # 플러그인 의존성 위상 정렬 및 Stage 1~3 실행기
│   ├── prepared.ts               # PreparedModule v3 직렬화/복원
│   └── presets.ts                # fast, balanced, hardened 및 동적 시드 프리셋 빌더
├── arch/
│   └── register/                 # Register VM 아키텍처 플러그인
│       ├── spec.ts               # Register OPS + DynamicSuperop 통합 정의
│       ├── peephole.ts           # [통합] 정적+동적 슈퍼오퍼 단일 패턴 매처/퓨전
│       ├── compiler.ts           # RegionNode → RegisterNodePayload 어셈블러
│       ├── validator.ts          # Register 바이트코드 구조/데이터플로우 검증기
│       └── emitter.ts            # switch 디스패처, 병합 핸들러(merge) JsAst 생성기
└── features/                     # 수직 슬라이스 플러그인 (설정 검증 + 변환 + 코덱 + 런타임 AST 완결)
    ├── slot-permutation/         # π_k 슬롯 치환 및 노드 전이 슬롯 리맵 훅
    ├── isa-permutation/          # 엔진별 물리 오피코드 전단사 치환 및 팔 순서 셔플
    ├── key-blinding/             # 문자열 상수 인터닝 + UTF16/WTF8 마스킹 + 언팩/리터럴 리더 훅
    ├── chaos-canopy/             # ChaosEnginePlugin 레지스트리(5종) + 그래프 경계 납치 + _ch AST
    ├── integrity-seal/           # INV-C1 다이제스트 체인 + 노드 코드 실링 + Tamper 대응(passive/degrade/trap)
    ├── node-pool/                # 수요 기반 노드 스폰, 핀 카운팅, LRU fill(0) 퇴거
    ├── sync-fiber/               # 협력적 파이버 슬라이스 & Decoy 스케줄러
    ├── async-hop/                # 마이크로태스크(queueMicrotask/Promise) 비동기 메쉬 호핑
    ├── per-call-lut/             # 호출별 KDF 키, 프레임 로컬 상수 LUT, Epoch refCount 소거
    ├── handler-mba/              # Int32 연산 선형 MBA 변이 인터셉터
    └── runtime-synthesis/        # Lv.2 new Function 핸들러 합성 인터셉터 & CSP 정적 폴백
```

---

## 4. 핵심 인터페이스 명세 (Core Type Contracts)

로컬 구현 시 그대로 파일의 뼈대로 삼을 수 있는 핵심 타입 계약이다.

### 4.1 `ir/spec.ts` — `IrOp` 단일 정본 메타데이터

```ts
import type { IrOp, IrTerminator } from './types.js';

export type ArchetypeKind = 'compute' | 'data' | 'control' | 'async';
export type IrOpName = IrOp['op'];

export interface IrOpSpec<K extends IrOpName = IrOpName> {
  readonly archetype: ArchetypeKind;
  /** 예외 발생 및 외부 관측 부수효과가 없는 순수 연산 여부 */
  readonly pure: boolean;
  /** 32비트 정수 도메인 닫힘 여부 (경계 납치 및 동적 슈퍼오퍼 후보 판정용) */
  readonly int32Closed: boolean;
  readSlots(op: Extract<IrOp, { op: K }>): readonly number[];
  writeSlots(op: Extract<IrOp, { op: K }>): readonly number[];
  /** 연속 슬롯 윈도우 예약 정보 (슬롯 퍼뮤테이션 고정 대상 자동 산출용) */
  contiguousWindow?(op: Extract<IrOp, { op: K }>): { readonly start: number; readonly count: number } | null;
}

// 컴파일 타임에 모든 IrOp 멤버의 명세 누락을 차단한다.
export type IrOpSpecTable = { readonly [K in IrOpName]: IrOpSpec<K> };
```

### 4.2 `graph/types.ts` — 1-Pass 처리를 위한 `MeshModuleGraph`

```ts
import type { BasicBlock, ConstantValue, ExceptionEntry } from '../ir/types.js';
import type { ArchetypeKind } from '../ir/spec.js';

export type NodeId = number;
export type EdgeId = number;

export interface HijackedIrOp {
  readonly op: 'ADD_I32' | 'SUB_I32' | 'BIT_XOR';
  readonly logicalDst: number;
  readonly logicalA: number;
  readonly logicalB: number;
}

/** 노드 간 전이 간선: 어셈블 전에 라우팅 방식과 납치된 연산을 모두 확정해 보유한다. */
export interface MeshEdge {
  readonly id: EdgeId;
  readonly fromNode: NodeId;
  readonly fromLocalBlock: number;
  readonly toNode: NodeId;
  readonly toLocalBlock: number;
  readonly hijackedOps: readonly HijackedIrOp[];
  /** 플러그인별 부착 메타데이터 (예: 선택된 Chaos 엔진 시퀀스, salt16 등) */
  readonly attachments: ReadonlyMap<string, unknown>;
}

export interface RegionNode {
  readonly id: NodeId;
  readonly archetype: ArchetypeKind;
  /** 배정된 VM 아키텍처 플러그인 ID (예: 'register', 'stack') */
  readonly archId: string;
  readonly engineVariant: number;
  readonly isHot: boolean;
  /** 노드 로컬 ID 공간으로 정규화된 블록 목록 (납치된 말미 연산은 이미 제거됨) */
  readonly blocks: readonly BasicBlock[];
  readonly exceptions: readonly ExceptionEntry[];
  /** 논리 슬롯 → 물리 슬롯 치환표 (옵션 활성 시 어셈블 전 확정 가능!) */
  readonly slotLayout?: readonly number[];
}

export interface MeshFunctionGraph {
  readonly fnId: number;
  readonly name: string;
  readonly strict: boolean;
  readonly isAsync: boolean;
  readonly isArrow: boolean;
  readonly paramCount: number;
  readonly totalParams: number;
  readonly localCount: number;
  readonly capturedCells: readonly number[];
  readonly fixedSlots: ReadonlySet<number>;
  readonly nodes: readonly RegionNode[];
  readonly edges: readonly MeshEdge[];
}

export interface MeshModuleGraph {
  readonly constants: readonly ConstantValue[];
  readonly functions: readonly MeshFunctionGraph[];
  readonly entries: readonly { readonly exportKey: string; readonly fnId: number }[];
  readonly metadata: ReadonlyMap<string, unknown>;
}
```
> **설계 포인트 (`slotLayout` 선확정)**: `fixedSlots`는 `IrOpSpec.contiguousWindow`로부터 어셈블 전에 100% 정확히 구할 수 있다! 따라서 `π_k`(`slotLayout`) 역시 바이트코드 어셈블 전에 `MeshFunctionGraph`에서 미리 확정할 수 있고, `Chaos`의 `HijackedOp` 물리 슬롯 매핑과 `perm` 배열 계산이 어셈블 전 그래프 단계에서 단 한 번에 끝난다. (단, 타깃 PC 오프셋만 어셈블 직후 `ticket` 역산 단계에서 채운다.)

### 4.3 `js-ast/` — 위생적 AST, 심볼 아레나, 인터셉터 컨텍스트

```ts
export type SymId = number & { readonly __brand: 'SymId' };

export type JsExpr =
  | { readonly kind: 'id'; readonly sym: SymId }
  | { readonly kind: 'raw_prop'; readonly obj: JsExpr; readonly prop: string }
  | { readonly kind: 'index'; readonly obj: JsExpr; readonly index: JsExpr }
  | { readonly kind: 'lit'; readonly value: string | number | boolean | null | bigint | undefined }
  | { readonly kind: 'array'; readonly elements: readonly JsExpr[] }
  | { readonly kind: 'object'; readonly props: readonly { readonly key: string; readonly value: JsExpr }[] }
  | { readonly kind: 'unary'; readonly op: '!' | '~' | '+' | '-' | 'typeof' | 'void'; readonly arg: JsExpr }
  | { readonly kind: 'bin'; readonly op: string; readonly left: JsExpr; readonly right: JsExpr }
  | { readonly kind: 'cond'; readonly test: JsExpr; readonly cons: JsExpr; readonly alt: JsExpr }
  | { readonly kind: 'assign'; readonly op: '=' | '+=' | '-=' | '|=' | '^=' | '??='; readonly target: JsExpr; readonly value: JsExpr }
  | { readonly kind: 'call'; readonly callee: JsExpr; readonly args: readonly JsExpr[] }
  | { readonly kind: 'new'; readonly callee: JsExpr; readonly args: readonly JsExpr[] }
  | { readonly kind: 'fn'; readonly params: readonly SymId[]; readonly body: readonly JsStmt[]; readonly isArrow?: boolean; readonly isGenerator?: boolean };

export type JsStmt =
  | { readonly kind: 'decl'; readonly kindType: 'const' | 'let'; readonly bindings: readonly { readonly sym: SymId; readonly init?: JsExpr }[] }
  | { readonly kind: 'expr'; readonly expr: JsExpr }
  | { readonly kind: 'block'; readonly stmts: readonly JsStmt[] }
  | { readonly kind: 'if'; readonly test: JsExpr; readonly cons: readonly JsStmt[]; readonly alt?: readonly JsStmt[] }
  | { readonly kind: 'for_inf'; readonly body: readonly JsStmt[] }
  | { readonly kind: 'for_range'; readonly iterSym: SymId; readonly init: JsExpr; readonly test: JsExpr; readonly step: JsExpr; readonly body: readonly JsStmt[] }
  | { readonly kind: 'while'; readonly test: JsExpr; readonly body: readonly JsStmt[] }
  | { readonly kind: 'switch'; readonly disc: JsExpr; readonly cases: readonly { readonly tests: readonly JsExpr[]; readonly body: readonly JsStmt[] }[]; readonly defaultBody?: readonly JsStmt[] }
  | { readonly kind: 'try'; readonly block: readonly JsStmt[]; readonly catchParam?: SymId; readonly catchBlock?: readonly JsStmt[]; readonly finalizer?: readonly JsStmt[] }
  | { readonly kind: 'return'; readonly arg?: JsExpr }
  | { readonly kind: 'throw'; readonly arg: JsExpr }
  | { readonly kind: 'break' }
  | { readonly kind: 'continue' }
  | { readonly kind: 'debugger' };

export interface RuntimeHelperDef {
  readonly id: string;
  build(ctx: RuntimeBuildContext): { readonly sym: SymId; readonly stmts: readonly JsStmt[] };
}

export interface RuntimeBuildContext {
  freshSym(hint?: string): SymId;
  /** 내장 객체 경로를 IIFE 최상단 상수로 1회 캡처 (예: ['Map', 'prototype', 'set']) */
  captureIntrinsic(path: readonly [string, ...string[]]): SymId;
  /** 요청된 헬퍼와 그 하위 의존 헬퍼만 위상 정렬해 번들에 자동 포함 */
  useHelper(def: RuntimeHelperDef): SymId;
  subSeed(namespace: string): number;

  // --- 합성 가능한 인터셉터 API (버그 ① 원천 방지) ---
  /** 일반 핸들러, 병합 핸들러, RegExp/Class 핸들러 모두 반드시 이 메서드로 상수 접근 */
  readConst(frameSyms: FrameSymbols, indexExpr: JsExpr): JsExpr;
  /** 일반 핸들러, 병합 핸들러, 슈퍼오퍼 모두 반드시 이 메서드로 Int32 이항 연산 생성 */
  emitInt32Binary(op: 'ADD_I32' | 'SUB_I32' | 'BIT_XOR', lhs: JsExpr, rhs: JsExpr): JsExpr;
}
```

### 4.4 `pipeline/types.ts` & `lifecycle.ts` — 플러그인 및 안전한 프레임 수명주기

```ts
export interface FrameSymbols {
  readonly ctx: SymId;
  readonly exec: SymId;
  readonly frames: SymId;
  readonly frame: SymId;
  readonly slots: SymId;
  readonly code: SymId;
  readonly consts: SymId;
  readonly pc: SymId;
  readonly thisVal: SymId;
}

/**
 * 모든 FeaturePlugin이 구현하는 통합 런타임 훅.
 * 프레임 배열(fs) 자체를 파괴적으로 pop하는 코드는 코어 Lifecycle만 생성하며,
 * 플러그인은 단일 frameSym에 대한 정리 문장만 반환한다 (버그 ② 원천 방지).
 */
export interface RuntimeHooks {
  emitTopLevelInit?(ctx: RuntimeBuildContext): readonly JsStmt[];
  wrapConstRead?(next: (f: FrameSymbols, idx: JsExpr) => JsExpr): (f: FrameSymbols, idx: JsExpr) => JsExpr;
  wrapInt32Binary?(
    next: (op: 'ADD_I32' | 'SUB_I32' | 'BIT_XOR', lhs: JsExpr, rhs: JsExpr, ctx: RuntimeBuildContext) => JsExpr,
  ): (op: 'ADD_I32' | 'SUB_I32' | 'BIT_XOR', lhs: JsExpr, rhs: JsExpr, ctx: RuntimeBuildContext) => JsExpr;

  extraFrameProperties?(fnSym: SymId, entryNodeSym: SymId, ctx: RuntimeBuildContext): readonly { readonly key: string; readonly value: JsExpr }[];
  onFrameEnter?(frameSym: SymId, fnIdExpr: JsExpr, ctx: RuntimeBuildContext): readonly JsStmt[];
  /** 정상 RET, 예외 언와인드, 비동기 취소 시 단일 프레임에 대해 정확히 1회 호출 보장 */
  onFrameRelease?(frameSym: SymId, ctx: RuntimeBuildContext): readonly JsStmt[];
  onNodeBeforeSwitch?(transition: NodeSwitchSymbols, ctx: RuntimeBuildContext): readonly JsStmt[];
  onNodeAfterSwitch?(transition: NodeSwitchSymbols, ctx: RuntimeBuildContext): readonly JsStmt[];
  transformProgramAst?(stmts: readonly JsStmt[], ctx: RuntimeBuildContext): readonly JsStmt[];
}

export interface FeaturePlugin<TOptions = void> {
  readonly id: string;
  readonly requires?: readonly string[];
  readonly runAfter?: readonly string[];

  validateOptions?(options: TOptions, enabledPlugins: ReadonlySet<string>): void;
  transformGraph?(graph: MeshModuleGraph, options: TOptions, ctx: CompileContext): MeshModuleGraph;
  transformArtifact?(artifact: BundleArtifact, options: TOptions, ctx: CompileContext): BundleArtifact;
  createRuntimeHooks?(options: TOptions, artifact: BundleArtifact): RuntimeHooks;
}

export interface VmArchitecturePlugin<TPayload = unknown> {
  readonly archId: string;
  supports(node: RegionNode, fn: MeshFunctionGraph): boolean;
  compileNode(node: RegionNode, fn: MeshFunctionGraph, module: MeshModuleGraph, ctx: CompileContext): CompiledNode<TPayload>;
  validateNode(node: CompiledNode<TPayload>, fn: MeshFunctionGraph): readonly ValidationIssue[];
  serializePayload(payload: TPayload, writer: ByteWriter): void;
  emitPayloadReader(readerApi: WireReaderSymbols, ctx: RuntimeBuildContext): JsExpr;
  emitDispatcher(group: ArchDispatchGroup<TPayload>, syms: FrameSymbols, ctx: RuntimeBuildContext): JsStmt;
}
```

---

## 5. 핵심 설계 개선 디테일 (구현 시 주의사항)

### 5.1 `selective` 모드의 단일 `ModuleIR` 통합 방법 (`frontend/` + `ir/lower/`)
기존처럼 각 `"use vmify"` 함수를 문자열로 잘라내어 `function __vmify_factory() { ... }`를 만들어 `parseSync`를 N번 다시 돌리지 않는다.
1. `parseSync`와 `analyzeScopes`는 원본 파일에 대해 **단 1회**만 수행한다.
2. `mode: 'selective'`일 때 `lowerProgram`에 `targetScopeIds` 목록을 전달하여, 선택된 최상위 타깃 함수들과 그 내부에 중첩된 함수들만 단일 `ModuleBuilder`의 `functions[]` 테이블에 올린다.
3. 타깃 함수 내부에서 `subtree` 바깥의 상위 네이티브 스코프 바인딩을 읽거나 쓰는 참조(`ReferenceInfo`)는 `LOAD_GLOBAL` / `STORE_GLOBAL` / `TYPEOF_GLOBAL`로 내리되, 호스트 스텁이 넘겨주는 라이브 `env` 브릿지(`Object.defineProperties(Object.create(null), ...)`)가 이를 가로채게 한다.
4. 이제 모든 타깃 함수가 처음부터 고유한 `fnId`와 공유 상수 풀을 가지므로:
   - `mergeSelectivePrograms`와 `relocateFunctionIds`가 완전히 삭제된다.
   - `selective` 모드에서도 모듈 전역 **`dynamicSuperops`가 정상 활성화**된다.
   - 외부 캡처가 없는 기명 함수 표현식이 불필요한 팩토리를 거치지 않고 직접 호출된다.

### 5.2 정적 + 동적 슈퍼오퍼 단일 패스 통합 (`arch/register/peephole.ts`)
- `superops.ts`의 정적 퓨전 규칙 7종(`JLT`, `JGT`, `JSEQ`, `JBITNZ`, `XOR_USHR`, `ROTL`, `ADD_JMP`)을 절차적 `if-else`가 아니라 선언적 `PeepholeRule[]` 배열로 정의한다.
- 실행 순서:
  1. 먼저 블록 말미의 정적 분기 퓨전(`JLT` 등) 및 블록 내부 고정 패턴(`ROTL`, `XOR_USHR`) 매칭 구간을 한 번의 스캔으로 확정하여 마킹한다.
  2. 마킹되지 않은 핫 블록(`isHotLoop === true`)의 연속 순수 `Int32` 구간에서 `DynamicSuperop` 윈도우(길이 2~3)를 마이닝하고 레지스터 폴딩을 수행한다.
  3. 마이닝 결과와 어셈블러 방출기가 동일한 매칭 리스트(`MatchedSpan[]`)를 소비하므로, 기존의 `mineRegisterSuperoperators` / `emitBlockWithSuperops` / `reservedTail` 3중 중복과 조건 불일치가 원천 제거된다.

### 5.3 Chaos Canopy 1-Pass 그래프 처리 + 사후 `ticket` 바인딩 (`features/chaos-canopy/`)
기존에 2-Pass 재어셈블이 필요했던 이유는 "타깃 노드의 물리 `targetPc`를 알아야 `ticket`을 역산할 수 있는데, 경계 연산 납치(`removeOps`)는 소스 노드의 코드 길이를 바꾼다"는 순환처럼 보이는 의존성 때문이었다. 이를 두 단계 훅으로 깔끔하게 쪼개면 재어셈블이 필요 없다:
1. **`transformGraph` (어셈블 전)**:
   - 각 `MeshEdge`에 대해 시드 기반으로 홉 수와 `ChaosEnginePlugin` 시퀀스를 배정한다 (`engine === 4` 하드코딩 대신 `lastPlugin.capabilities.supportsEntanglement` 검사!).
   - 마지막 홉 플러그인이 `supportsEntanglement`를 지원하고 소스 블록 말미가 납치 조건(비-핫블록, `try` 외부, 순수 `Int32` 연산 1~2개)을 만족하면, **그 즉시 `RegionNode`의 블록에서 해당 연산을 제거하고 `MeshEdge.hijackedOps`로 이동**시킨다.
2. **`transformArtifact` (어셈블 직후)**:
   - 이제 모든 노드가 단 1회만 어셈블되어 정확한 물리 `(targetNode, targetPc)` 오프셋이 확정되어 있다.
   - 각 `MeshEdge`가 확정된 `targetOut32 = (targetNode << 16) | targetPc`와 선확정된 `slotLayout`(`π_A → π_B`)을 사용해 `plugin.synthesize(...)`로 `prog`와 `ticket`을 1회 생성하고, `CHAOS_JUMP` 플레이스홀더 픽스업 워드에 `(edgeId, salt16)`을 채워 넣는다.

### 5.4 공유 런타임 마이크로 헬퍼 (`codec/runtime-helpers.ts`)
중복 방출되던 런타임 루프들을 아래 5개의 원자적 `RuntimeHelperDef`로 통합한다:
- `HELPER_FNV1A_MIX`: `(h, v) => Math.imul((h ^ (v >>> 0)) >>> 0, 16777619) >>> 0` (`integrity`, `nodePool`, `perCall`, `chaos` 공용)
- `HELPER_XOR_BYTES`: xorshift32 바이트 스트림 복호화 (`unpack`, `blind`, `perCall` 공용)
- `HELPER_B64_DECODE`: Base64 문자열 → `Uint8Array` (`unpack`, `blind` 공용)
- `HELPER_STR_DECODE`: UTF-16 / WTF-8 바이트 → JS 문자열 (`unpack`, `blind`, `perCall` 공용)
- `HELPER_CHAOS_HASH`: 함수의 `chaos` 엣지 테이블 초기 다이제스트 폴딩 (`integrity`, `nodePool` 공용)

---

## 6. 단계별 로컬 리팩터링 실행 로드맵 (Step-by-Step)

기존 40여 개 테스트 스위트를 깨뜨리지 않고 안전하게 전환하기 위해 아래 6단계 순서로 진행하는 것을 권장한다.

### Phase A: 현행 테스트 안전망 보강 (선택적 선행, ~0.5일)
- [ ] 섹션 2.1에서 발견된 버그 2건에 대한 실패 재현 테스트 작성:
  1. `hardened` + `perCallDecode: true` + 단일 노드 내 `CONST` & `LOAD_GLOBAL` 동시 사용 케이스.
  2. `seal: true` + `perCallDecode: true` + 핸들러 없는 동기/비동기 함수에서 예외 `throw` 후 `perCallStats().refCount === 0 && activeLuts === 0` 단정 케이스.

### Phase B: 기반 계층 구축 (`ir/spec.ts`, `ir/oracle.ts`, `js-ast/`)
- [ ] **B-1 (`ir/spec.ts`)**: `IrOp` 전 항목 메타데이터 테이블 작성. 미구현 죽은 IR(`INSTANCEOF`, `GET_KEYS`, `NEW_TARGET`)을 정리하거나 lowering/실행기를 마저 연결해 `satisfies Record<IrOpName, IrOpSpec>` 통과.
- [ ] **B-2 (`ir/oracle.ts`)**: `runtime/coerce.ts`와 `runtime/values.ts`를 재사용하여 `ModuleIR` 직접 실행 인터프리터 구현. 기존 `lower.test.ts`, `scope-oracle.test.ts`, `async.test.ts`, `differential.test.ts` 코퍼스를 `oracle`에 물려 100% 일치 확인.
- [ ] **B-3 (`js-ast/`)**: `SymId` 아레나, 연산자 우선순위 기반 프린터, `RuntimeBuildContext`(`useHelper`, `captureIntrinsic`) 구현 및 단위 테스트 작성 (`oxc-parser`로 프린터 출력을 다시 파싱해 구문 오류 0건 및 연산자 결합 법칙 보존 검증).

### Phase C: 단일 `ModuleIR` 프론트엔드 & `MeshModuleGraph` 도입
- [ ] **C-1 (`frontend/` + `ir/lower/`)**: `selective` 모드가 문자열 재파싱 없이 단일 `ModuleIR`(다중 엔트리)을 생성하도록 통합.
- [ ] **C-2 (`graph/`)**: `ModuleIR` → `MeshModuleGraph` 파티셔너 구현 (`fixedSlots` 정적 추출 포함).

### Phase D: 파이프라인 코어 & `arch/register` 이식 (`fast` 개통)
- [ ] **D-1 (`pipeline/`)**: `FeaturePlugin` 위상 정렬 러너, `FrameLifecycle`(단일 루프 비파괴 프레임 해제), 인터셉터 체인(`readConst`, `emitInt32Binary`) 구현.
- [ ] **D-2 (`arch/register/`)**: 통합 `peephole.ts`(정적+동적 슈퍼오퍼), 어셈블러, 검증기, `JsAst` 기반 디스패처(`emitter.ts` — 병합 핸들러 포함) 구현.
- [ ] **D-3**: 플러그인 없는 기본 레시피(`fast` 프리셋)로 전체 차분 테스트 코퍼스 통과 확인 (`runtime/features.ts` 미사용).

### Phase E: 수직 `FeaturePlugin` 순차 이식 (`balanced` & `hardened` 개통)
각 플러그인은 독립 디렉터리로 만들고 하나씩 켜면서 차분 테스트를 통과시킨다:
- [ ] **E-1**: `slot-permutation` (`π_k` 그래프 레이아웃 선확정 + `_mv` 전이 훅)
- [ ] **E-2**: `isa-permutation` (엔진별 256 전단사 치환 + 팔 셔플)
- [ ] **E-3**: `key-blinding` + `codec/` 패커 연결 (`codec/runtime-helpers.ts` 공유)
- [ ] **E-4**: `chaos-canopy` (5종 엔진 플러그인 이식 + `transformGraph` 1-Pass 경계 연산 납치 + `transformArtifact` 티켓 역산)
- [ ] **E-5**: `integrity-seal` + `node-pool` (`INV-C1` 체인, 코드 실링, LRU pin/wipe)
- [ ] **E-6**: `sync-fiber` + `async-hop` (`INV-T1~T4` 계약 테스트 통과 확인)
- [ ] **E-7**: `per-call-lut` + `handler-mba` + `runtime-synthesis` (인터셉터 체인 및 `FrameLifecycle`을 통해 Phase A의 버그 테스트 2건이 자연스럽게 통과하는지 확인!)
- [ ] **E-8 (레거시 청소)**: 구 `runtime/vm.ts`, 구 `runtime/emit/*`, 구 `runtime/features.ts`, 구 `backends/pipeline.ts` 일괄 삭제.

### Phase F: 동적 프리셋 확장 & 이종 아키텍처 실증
- [ ] **F-1 (`pipeline/presets.ts`)**: `fast`, `balanced`, `hardened` 외에 시드로부터 플러그인 파라미터·엔진 풀·아키텍처 조합을 결정론적으로 변주하는 `createPolymorphicPreset(seed)` 빌더 추가.
- [ ] **F-2 (`arch/stack/` 또는 파일럿 커스텀 ISA)**: 두 번째 `VmArchitecturePlugin`을 구현해 기존 파이프라인/플러그인 코드 수정 **0줄**로 한 함수 내 이종 VM 실행 패리티 실증.
- [ ] **F-3 (`packages/bench`)**: 번들 크기(`min+gzip`), 핫 루프 성능(`ns/op`), 2-시드 AST Jaccard 유사도(새 `JsAst` 심볼/구조 변이 패스 적용 후 개선폭 측정) 최종 게이트 검증.

---

## 7. Rust 포팅 대비 설계 체크리스트 (Portability Guardrails)

TypeScript로 v2를 구현할 때 아래 4가지 규칙을 지켜두면 추후 Rust(`oxc` 크레이트 직접 연동)로 포팅할 때 재설계 없이 기계적 번역이 가능하다.

1. **클래스 상속(`extends`) 금지**: 모든 IR, 그래프 노드, `JsAst` 노드는 태그드 유니온(`readonly kind: '...'`) 데이터 구조체로만 표현한다 (Rust `enum` 1:1 매핑).
2. **런타임 리플렉션 및 동적 프로퍼티 조작 지양**: 플러그인 설정과 부착 메타데이터는 타입이 명시된 불변 레코드로 관리한다.
3. **인덱스 기반 Arena 지향**: `SymId`, `NodeId`, `EdgeId`, `FnId`는 객체 포인터 참조 대신 정수 인덱스로 유지한다 (Rust 소유권/생명주기 충돌 방지).
4. **결정론적 순회 순서 강제**: `Map`/`Set`을 순회해 바이트코드나 AST를 방출할 때는 반드시 키 정렬 또는 삽입 순서가 보장된 배열을 사용해 TS와 Rust 양쪽에서 동일 시드 바이트 동일성(Bit-exact reproducibility)을 확보할 수 있게 한다.