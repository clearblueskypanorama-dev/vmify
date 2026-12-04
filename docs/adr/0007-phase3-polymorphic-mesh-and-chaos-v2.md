# ADR-0007: Phase 3 (`G-3`) 다형성 메쉬 파이프라인, 플러그인 혼돈 수풀 v2, 그리고 AI 저항성 심화

- **상태**: 채택 (Accepted, 설계 확정 — `M3.0`~`M3.3` 구현 완료(2026-12-04))
- **날짜**: 2026-12-04
- **관련 문서**: [SPEC.md](../SPEC.md), [IR.md](../IR.md) §4.16, [RUNTIME_CONTRACT.md](../RUNTIME_CONTRACT.md) §3.1·§5·§6, [BENCH_GATES.md](../BENCH_GATES.md) §3.6·§4, [ADR-0005](./0005-role-archetypes-and-chaos-canopy.md), [ADR-0006](./0006-stack-backend-and-mesh-plugin.md) (Deferred), [vmify_chaos_vm_paradigm_shift_archive.md](../idea-note/vmify_chaos_vm_paradigm_shift_archive.md)

---

## 배경

Phase 2(`M2.0`~`M2.5`, `G-2`) 완료 후 저장소에는 아키타입 메쉬, `π_k`, `INV-C1`, `Chaos Canopy v1`(3종 엔진), `NodePool`, 양방향 `env` 브릿지, 2단계 `prepareIR`/`synthesizeFromIR`가 모두 갖춰졌다. `ADR-0006`(`G-2.5` `StackBackend`)을 공수 대비 보안·AI 저항성 편익 부족으로 보류하고 Phase 3(`G-3`)로 직행하기로 결정하면서, 다음 세 가지 구조적 과제를 먼저 해결해야 한다.

1. **확장성·유지보수성 병목**: 현재 혼돈 엔진 3종이 `runtime/types.ts`, `runtime/chaos/index.ts`, `runtime/emit/chaos.ts`, `mesh/chaos.ts`, `isa/validate.ts` 5개 파일에 하드코딩되어 있고, `compileMeshFunction`(`backends/register.ts`)과 `prepared.ts`가 모든 변환을 단일 절차로 엮고 있다.
2. **Phase 2 잔여 정적 노출 부채**: `D12 (a)`에서 이연한 엔진별 ISA opcode 치환과 `D17`에서 기준선 스냅샷으로만 가드한 평문 프로퍼티 키·문자열 노출(`KEY_EXPOSURE_BASELINES`)을 `0건`으로 제거해야 한다.
3. **진정한 이종성·비국소 얽힘(Entanglement) 및 핫 루프 속도 회복**: `Chaos Canopy v1`은 슬롯 위치 재배치(`π_A → π_B`)와 점프 라우팅만 담당하고, 방출 JS 러너도 고정 템플릿이다. `G-3`에서는 시드별 방출 JS AST 변이, 무변수 함수형 패러다임(`CombinatorSpine`), 라우터 우회 시 비즈니스 계산 자체가 깨지는 경계 얽힘(Kerckhoffs Judo), 그리고 핫 루프 동적 슈퍼오퍼로 속도·저항성을 동시에 끌어올린다.

이 ADR은 Phase 3의 구조화·커스텀 자유도·구현 순서(`M3.0`~`M3.3`)를 확정한다(`D24`~`D31`).

---

## 결정

### D24. 계층형 내부 레지스트리와 선언적 `MeshProfile` (중첩 오버라이드 · `metadata` · `seal`/`integrity` 규약)

- **목표 수준**: 외부 공개 3rd-party 플러그인 SDK는 Phase 5 이후로 보류하고, Phase 3에서는 **계층형 내부 레지스트리 + 선언적 파이프라인 프로필**을 확립한다.
- **`ObfuscateOptions.profile?: MeshProfileOverride`**로 고급 사용자가 프리셋 기본 프로필의 엔진 풀·패스 활성 여부를 중첩 필드 단위까지 선언적으로 오버라이드할 수 있게 연다(`Partial<MeshProfile>`은 중첩 `chaos` 부분 지정을 못하므로 전용 오버라이드 타입을 정의한다).

```ts
export type ChaosEngineName =
  | 'braid'
  | 'map-queue'
  | 'gen-ping-pong'
  | 'combinator-spine'
  | 'invertible-dag';

export interface MeshChaosProfile {
  readonly enabled: boolean;
  readonly maxHops: 1 | 3;
  readonly engines: readonly ChaosEngineName[];
  /** Cold 경계 순수 `Int32` 연산 납치 + 값-도메인 재인코딩 (`M3.2`). */
  readonly boundaryEntanglement: boolean;
  readonly budgetBytes: number;
}

/** `synthesizeFromIR` 소유 프로필(IR 재파싱 없이 시드별로 전환 가능). */
export interface MeshProfile {
  readonly engines: boolean;
  readonly pi: boolean;
  readonly integrity: boolean;
  readonly seal: boolean;
  readonly isaPermutation: boolean;
  readonly keyBlinding: boolean;
  readonly keyBlindingMode: 'utf16' | 'wtf8';
  readonly chaos: MeshChaosProfile;
  readonly dynamicSuperops: boolean;
  readonly handlerMba: boolean;
  readonly mergedHandlers: boolean;
}

export type MeshProfileOverride = Omit<Partial<MeshProfile>, 'chaos'> & {
  readonly chaos?: Partial<MeshChaosProfile>;
};
```

- **2단계 합성 호환**: 모든 `MeshProfile` 필드는 `PreparedModule`에 저장된 `ModuleIR` 위에서 재파싱 없이 `synthesizeFromIR`가 결정적으로 적용한다.
- **유효 프로필 메타데이터**: 최종 병합된 `MeshProfile`을 `ObfuscateResult.metadata.profile`에 기록해, 동일 `seed`라도 서로 다른 `profile` 산출물을 식별할 수 있게 한다.
- **유효성 불변식**:
  - `preset === 'fast'`에 `profile` 오버라이드를 함께 넘기면 `RangeError`로 즉시 거부한다(`fast` 기준선 보호).
  - **`seal` ↔ `integrity` 결합**: `sealProgramNodes`는 각 노드의 키스트림을 `prevDigest(k)`(`INV-C1`)에서 유도하므로 **`seal: true && integrity: false`는 `RangeError`로 거부**한다. 반대로 `seal: false && integrity: true`는 평문 `INV-C1` 다이제스트를 계산하는 유효 조합(`M2.2` 동작)으로 허용한다.

---

### D25. 4단계 타입드 `MeshPipeline`과 논리↔물리 opcode 경계 고정 (납치 확정 시 3b 재어셈블 포함)

`compileMeshFunction`과 `prepared.ts`에 흩어져 있던 변환 절차를 **4개의 고정 단계 + 3b 재어셈블**로 분해한다.

```
FunctionIR
  │
  ▼ [Stage 1: IRPass]       — 노드 분할 후, 어셈블 전 IR 변환
    • planMeshFunction (regions + hotBlocks + nodeArchetypes)
    • D18 NodeRewriteContext ({ fnId, nodeIndex, archetype, variantSeed, hotBlocks, slotReads })
    • M3.2 Cold 경계 순수 Int32 연산 납치 후보 태깅 (원본 블록 보존 + HijackedEdgeOp 사이드카)
    • M3.3 핫 루프 Dynamic Superop 마이닝 (Program-local DynamicSuperopTable 생성)
  │
  ▼ [Stage 2: NodePass (pass A)] — 어셈블 후 평문 VmNodeCode[] 변환
    • Assembler 조립 (논리 Op 0..88 + ephemeral superop id 128..135)
    • π_k 슬롯 치환 (`mesh/permute.ts`)
    • 아키타입 엔진 배정 (`node.engine`)
    • M3.1 문자열·프로퍼티 키 블라인딩 (모듈/노드 상수 풀 마스킹)
  │
  ▼ [Stage 3: EdgePass]      — 교차 노드 엣지 합성 + 납치 커밋 결정
    • ChaosEngineRegistry 기반 1~3-hop 합성 (`mesh/chaos.ts`)
    • M3.2 InvertibleDag 플랜 생성 + 납치 연산 커밋 결정(적용은 Stage 3b)
    • 비진입 노드(`k ≥ 1`) 평문 `y` 생략
  │
  ▼ [Stage 3b: NodePass 재실행 (pass B)] — 납치 확정 함수만
    • pass A에서 Engine 4에 배정된 `HijackedEdgeOp` 후보가 있으면, 해당 함수만
      IRPass를 `removeOps` 집합과 함께 재실행하고 NodePass부터 다시 어셈블한다
    • EdgePass를 pass A의 `edgeKey → 엔진` 강제 배정으로 1회 재계획한다
    • 재계획이 사이트·예산·엔진 배정을 재현하지 못하면 pass A 결과로 원자적 폴백
  │
  ▼ [Stage 4: FinalizePass] — 프로그램 전체 확정 (selective 재배치 포함)
    1. [selective] mergeSelectivePrograms + relocateFunctionIds (논리 Op + superops 테이블)
    2. validateProgram (논리 Op + superops 테이블)
    3. analysis = analyzeProgram(program)  // usedOpcodes / engineOpcodes / RuntimeFeatures 확정
    4. M3.1 엔진별 ISA 치환 (`remapProgramOpcodes` → 물리 opcode, `engineMaps` 사이드카 생성)
    5. sealProgramNodes (물리 code 실링 + 최종 암호문 INV-C1 다이제스트 확정)
    6. packProgram(v5) / emitStandaloneRuntime(sealed, { analysis, engineMaps, chaosPlans, superops })
```

- **논리 ↔ 물리 opcode 경계 (오판 원천 차단)**:
  - Stage 1~3b와 Stage 4의 `relocate` / `validate` / `analyzeProgram`은 **항상 논리 `Op` id**에서만 동작한다.
  - `emitStandaloneRuntime`은 `options.analysis`가 주입되면 물리 코드를 재스캔하지 않고 주입된 `ProgramAnalysis`를 사용한다(`options.analysis`가 없는 기존 단위 테스트·직접 호출은 논리 프로그램 전제로 자체 `analyzeProgram`을 실행).
  - **Wire v5에는 `opcodeMap`을 싣지 않는다**: standalone JS는 `case enc_e[logicalOp]:`로 이미 물리 opcode를 직접 디스패치하므로 런타임 `enc_e`/`dec_e` 테이블이 필요 없다(번들 추가 0 B, 핫 루프 `0 ns/op`).
  - 인프로세스 `runVm`은 평문 논리 프로그램을 실행하거나, 물리·실링·언팩 왕복 패리티 테스트 시 `VmRunOptions.engineMaps` 역표(`dec_e[physicalOp] → logicalOp`)를 받아 물리 코드를 논리 핸들러로 해석한다.
- **납치 연산은 어셈블 후 코드 패치로 제거하지 않는다 (2-pass 고정)**:
  - `EdgePass`는 `HijackedEdgeOp`를 실제로 적용하지 않고 `edgeKey = (fnId, sourceNode, sourceBlockId)`별 엔진 배정과 제거할 IR 연산 위치만 확정한다.
  - Stage 3b가 해당 함수의 `IRPass`를 `removeOps`와 함께 재실행하고 NodePass를 다시 수행한다. pass A의 `edgeKey → 엔진` 강제 배정으로 EdgePass를 재계획해 사이트·`CHAOS_JUMP` target·엔진 배정을 재현한다.
  - 재계획이 실패하거나 함수 바이트 예산을 초과하면 pass A의 어셈블 결과·원본 블록을 그대로 사용한다(원자적 폴백). 어셈블된 `node.code`를 사후 절단·재작성하는 경로는 금지한다.
  - `π_k`는 `(seed, fnId, nodeIndex)`만으로 유도되므로 pass A/B에서 동일하다. `HijackedEdgeOp`의 타깃 슬롯(`π_B`)과 `hop.prog` 디스크립터도 pass B에서 재생성한다.
  - Stage 3b는 pass A의 `planMeshFunction` 결과(`regions`/`hotBlocks`/`nodeArchetypes`)와 `DynamicSuperopTable`을 **고정 입력으로 재사용**하고 납치 연산 제거만 적용한다. 파티션·핫 블록·슈퍼오퍼를 다시 마이닝하지 않는다.
- **`M3.0` 무회귀 게이트**: 기존 전체 테스트 스위트(35개 파일, 실행 테스트 922건 기준) 100% 통과 및 `fast` literal/packed golden SHA-256 완전 불변.

---

### D26. 2계층 통합 `ChaosEnginePlugin` 완결 타입과 자동 패리티 하네스 (`M3.0`)

정적 혼돈 엔진(`0..3`)과 시드별 JS AST 합성형 엔진(`4: InvertibleDag`)을 **단일 플러그인 계약**으로 통합한다. 신규 엔진 추가는 **1개 파일 작성 + 레지스트리 등록 1줄**로 닫힌다.

```ts
export interface HijackedEdgeOp {
  readonly op: 'ADD_I32' | 'SUB_I32' | 'BIT_XOR' | 'ROTL';
  /** `EdgePass`에서 타깃 물리 슬롯(`π_B`)으로 해석된 슬롯 번호. */
  readonly dst: number;
  readonly a: number;
  readonly b: number;
}

export interface ChaosEngineCapabilities {
  readonly maxSlots: number;
  readonly allowFirstHop: boolean;
  readonly allowMultiHop: boolean;
  /** 시드별 방출 JS AST가 변이하는 합성형 엔진 여부. */
  readonly polymorphicEmit: boolean;
  /** `HijackedEdgeOp` 및 `Int32` 값-도메인 재인코딩 지원 여부. */
  readonly supportsEntanglement: boolean;
}

export interface ChaosSynthesisInput {
  readonly seed: number;
  readonly slotCount: number;
  /** 소스→타깃 슬롯 치환표 (`out[perm[i]] = in[i]` 또는 엔진별 표준 규약). */
  readonly perm: readonly number[];
  readonly targetOut32: number;
  readonly salt: number;
  /** 빌드 단위 합성 플랜(정적 엔진은 `undefined`, `InvertibleDag`는 `DagPlan`). */
  readonly plan?: unknown;
  /** `boundaryEntanglement` 활성 시 이 엣지에 결합할 순수 `Int32` 연산 목록. */
  readonly hijackedOps?: readonly HijackedEdgeOp[];
}

export interface ChaosSynthesisResult {
  readonly prog: Uint8Array;
  readonly ticket: number;
}

export interface ChaosRunResult {
  readonly slots: SlotFile;
  readonly out32: number;
}

export interface ChaosEmitContext {
  readonly seed: number;
  /** 빌드 단위 합성 플랜(`InvertibleDag`는 `DagPlan`, 정적 엔진은 `undefined`). */
  readonly plan?: unknown;
}

export interface ChaosEnginePlugin {
  readonly id: number;
  readonly name: ChaosEngineName;
  readonly capabilities: ChaosEngineCapabilities;
  /** 비순환 폴백 체인상 다음 엔진 id(종단이면 `undefined`). */
  readonly fallbackTo?: number;

  /** 빌드 시드에서 엔진 단위 합성 플랜을 1회 생성(정적 엔진은 미구현). */
  createBuildPlan?(buildSeed: number): unknown;
  supports(slotCount: number): boolean;
  synthesize(input: ChaosSynthesisInput): ChaosSynthesisResult | null;
  run(slots: SlotFile, s0: number, prog: Uint8Array, plan?: unknown): ChaosRunResult;
  emitPrelude?(ctx: ChaosEmitContext): readonly string[];
  /** `_ch` 분기 본문 JS 문장들(`s`, `o`, `s0`, `pg` 입력, `{ s: o, o: out32 }` 반환). */
  emitArm(ctx: ChaosEmitContext): readonly string[];
}
```

- **`plan` 출처와 저장 위치**:
  - 정적 엔진(`0..3`): `createBuildPlan` 없음(`plan = undefined`). 엣지별 상태는 전부 `(ticket, salt, prog)`에 담긴다.
  - 합성형 엔진(`4: InvertibleDag`): `createBuildPlan(deriveSubSeed(seed, 'chaos-dag'))`가 빌드당 1개의 `DagPlan`을 생성해 `emitArm({ seed, plan })`에 전달하고, `runVm` 패리티용으로 `VmRunOptions.chaosPlans`에 주입한다. 엣지별 치환·`HijackedEdgeOp` 데이터는 전부 `hop.prog: Uint8Array`에 직렬화된다(와이어 추가 필드 없음).
- **`fallbackTo` 발동 조건**:
  - `resolveEngine`이 `supports(slotCount) === false`(슬롯 수 초과·내장 API 미캡처)이거나 `synthesize()`가 `null`을 반환할 때 `fallbackTo` 체인을 따라 다음 엔진으로 1회 이상 전진한다(비순환 체인 고정, 무한 루프 불가).
  - `hijackedOps`가 붙은 엣지가 `supportsEntanglement: false` 엔진으로 강등되면 납치를 원자적으로 취소하고 원본 블록 연산을 유지한다.
  - 체인이 끝날 때까지 합성에 실패하거나 함수 바이트 예산을 초과하면 함수 전체를 `MESH_JUMP`로 원자적 폴백한다(`M2.3` 계약 유지).
- **자동 패리티 하네스**: `ChaosEngineRegistry.all()`을 순회하며 모든 등록 엔진에 대해 `synthesize → run(TS) === emitted _ch(JS)`, `SlotFile` 종류 보존(`Array`/`Int32Array`/`Float64Array`), `Map.prototype` 오염 내성, 경계 슬롯 수를 자동 검증한다. `validateProgram`도 `ChaosEngineRegistry.has(hop.engine)`를 사용한다.

---

### D27. `M3.1` 엔진별 시드 치환 `case` 라벨과 문자열·프로퍼티 키 블라인딩

1. **엔진별 시드 치환 `case` 라벨 (`D12 (a)` 해소)**:
   - 각 아키타입 엔진 `e`는 `deriveSubSeed(seed, 'isa:' + e)`로 논리 opcode 집합(`0..88` + 해당 엔진의 동적 슈퍼오퍼 id)에 대한 **엄격한 전단사 치환표 `enc_e[logicalOp] -> physicalOp`**를 생성한다.
   - Stage 4에서 `node.code[pc]`를 `enc_e[op]`로 치환하고, standalone `switch (c[pc])`의 각 팔을 **`case ${enc_e[op]}:`**로 방출하며 팔 배치 순서도 `deriveSubSeed(seed, 'arm-order:' + e)`로 셔플한다.
   - **핫 루프 추가 비용 = `0.00 ns/op`**(런타임 LUT 조회 없음).

2. **상수 풀 문자열·프로퍼티 키 블라인딩 (`D17` 부채 해소)**:
   - **범위 명확화**: 블라인딩 대상은 **VM 상수 풀(`consts`)의 모든 문자열 상수**(프로퍼티 키·전역 이름·문자열 리터럴)다.
     - `mode: 'full'`에서는 출력 번들 전체(`literal`·`packed` 모두)에서 정적 프로퍼티 키 및 소스 문자열 평문 노출이 **0건(`[]`)**이다.
     - `mode: 'selective'`에서는 네이티브 호스트 코드와 외부 바인딩을 가리키는 `buildEnv` 스텁 식별자가 JS 문법상 네이티브 소스에 남아야 하므로, **VM 런타임 및 상수 풀 내부의 평문 노출 0건**을 계약 범위로 한다.
   - **중복 인코딩 방지 & 복원 시점**:
     - 빌드 시 **`BlindedStringTable`**이 고유 문자열 값을 `stringId`로 인터닝하고, 마스크 시드를 `deriveSubSeed(seed, 'str:' + stringId)`로 유도한다. 같은 문자열은 노드가 달라도 동일 마스크를 쓰므로 `(fnId, nodeId)`별 중복 인코딩·인덱스 모호성이 없다. `TAG_BLINDED_STRING`(8, masked UTF-16 코드 유닛)과 `TAG_BLINDED_STRING_WTF8`(9, masked WTF-8/CESU-8)에는 `maskSeed`를 저장하므로 런타임은 테이블이 필요 없다. 모드는 `profile.keyBlindingMode`로 선택한다(기본 `utf16`).
     - **복원 시점**: `GET_PROP` 매 실행마다 복호화하지 않고 **언팩 시점 또는 `NodePool` 노드 최초 스폰 시점에 `node.consts`로 1회 디코드**한다 → 핫 루프 프로퍼티 접근 추가 비용 **`0.00 ns/op`**.

---

### D28. Pre-1.0 단일 와이어 포맷 `version = 5` 및 `fast` golden 정책

- Pre-1.0 단일 버전 정책(`IR.md §4.10`)에 따라 `M3.1`에서 `packages/core/src/pack/wire.ts`의 `WIRE_VERSION`을 **`5`**로 1회 올리고, 리더(`deserializeProgram`·standalone `_u`)는 `version !== 5`를 `RangeError`로 거부한다.
- **상수 태그 추가**: 기존 `wire.ts`는 `TAG_UNDEFINED=0 .. TAG_BIGINT=6, TAG_REGEXP=7`을 사용하므로 신규 블라인딩 문자열 태그를 **`TAG_BLINDED_STRING = 8`**(`u32 maskSeed` + `varint byteLen` + masked UTF-16 코드 유닛)과 **`TAG_BLINDED_STRING_WTF8 = 9`**(masked WTF-8/CESU-8)로 배정한다(`fast`는 `TAG_STRING = 5` 유지).
- **`fast` golden 정책 (`M2.4` 선례 동일)**:
  - **`fast` literal golden SHA-256**: 바이트 단위 **100% 불변**.
  - **`fast` packed golden SHA-256**: `M2.4`(`v3 → v4`)와 동일하게 `M3.1`에서 1바이트 와이어 헤더(`4 → 5`)와 `_u` 버전 검사(`!== 5`) 변경분만 반영해 **1회 재고정**한다(크기 증가 `0 B`, 시맨틱·압축 페이로드 불변).
- **`M3.2`/`M3.3` 와이어 무변경**: 신규 혼돈 엔진 id(`3`, `4`)와 `InvertibleDag`/`HijackedEdgeOp` 데이터는 기존 `VmChaosHop.engine`/`prog: Uint8Array`에 수납하고, `M3.3` 동적 슈퍼오퍼는 물리 opcode 워드(`node.code`)로만 저장하며 핸들러는 JS로 방출되므로 추가 와이어 필드가 없다. Phase 3 전체가 `version = 5`로 완결된다.

---

### D29. `M3.2` Chaos Canopy v2 — `CombinatorSpine` · `InvertibleDag` · Kerckhoffs Judo ABI

> **구현 단위 (2026-12-04 확정)**: `M3.2a` `CombinatorSpine` → `M3.2b` `InvertibleDag` → `M3.2c` Kerckhoffs Judo 2-pass. 각 단위는 독립 커밋이며, 엔진 3·4는 아래 프로토타입 게이트를 통과한 뒤 엔진 풀에 편입한다. 와이어는 `version = 5`를 유지하고 `hop.engine`의 `u8` 값만 `0..4`로 확장한다.

- **엔진 선택·프로필 기본값**: enabled 풀에서 시드 기반 균등 선택. `balanced` = `[braid, map-queue, combinator-spine]`(1-hop), `hardened` = 5종(1~3-hop). `boundaryEntanglement`는 `hardened`에서 기본 `true`다.
- **커밋 단위**: `M3.2a` 엔진 3 + 엔진 id/와이어 리더 확장 + 프로토타입 테스트, `M3.2b` 엔진 4 + Atom/T-함수 역산 + `chaosPlans`, `M3.2c` 후보 태깅 + 2-pass 재어셈블 + 우회 불가 테스트. 각 단위는 `tsc`, 영향 테스트, 전체 스위트 배치 실행을 통과한 뒤 커밋한다.

1. **Engine `3: CombinatorSpine`** (`SKI+C`/`B` 무변수 그래프 축약 — [idea-note](../idea-note/vmify_chaos_vm_paradigm_shift_archive.md) §3.1·§5A):
   - 고정 `Int32Array` 힙 위에서 `S`/`K`/`I`/`B`/`C` 축약 + 말단 델타 콤비네이터(슬롯 스왑·해시)를 제로 할당으로 실행(`maxSlots = 256`, `allowFirstHop = true`, `allowMultiHop = true`, `MAX_REDUCTION_STEPS` 정적 종료 보장, ~300 B min+gzip).
   - `prog` = `[stepCount, (tag, operand)*]`. `synthesize`는 `perm`을 인접 전치의 합성으로 인코딩하고 말단 델타로 `out32`를 맞춘 뒤 `ticket`을 역산한다.
   - **프로토타입 게이트**: `synthesize → run`이 `Array`/`Int32Array`/`Float64Array`에서 레이아웃·`out32`를 재현하고 `MAX_REDUCTION_STEPS`를 넘지 않으며 힙 할당이 `0`임을 먼저 고정한다. 실패하면 엔진 3을 풀에서 제외하고 결과를 보고한다.

2. **Engine `4: Constructive Invertible DAG`** (시드 합성형 다형성 러너 — [idea-note](../idea-note/vmify_chaos_vm_paradigm_shift_archive.md) §4.1):
   - **원시 가역 Atom 풀** (`Int32` 닫힘, 구조적 전단사 증명 보유):
     - 단항: 홀수 곱셈 아핀(`(Math.imul(x, odd) + c) | 0`, $\gcd(\text{odd}, 2^{32})=1$), 비트 회전(`rotl32`/`rotr32`), **2-adic T-함수**(`(x + (Math.imul(x, x) | C)) | 0`, $C \equiv 5, 7 \pmod 8$, Klimov-Shamir 정리에 의해 $\mathbb{Z}/2^{32}\mathbb{Z}$ 단일 순환 전단사), 상수 XOR. T-함수의 역산은 OR 항 때문에 미분 기반 Newton을 그대로 적용할 수 없으므로 **출력 비트 $i$가 입력 비트 $\le i$에만 의존하는 성질을 이용한 비트 단위 삼각 역산(최대 32스텝, 정확)**을 기본으로 한다. 5-스텝 Newton은 프로토타입이 전 구간 성립을 증명할 때만 최적화로 허용한다.
     - 이항: $SL(2, \mathbb{Z})$ 전단(`a = (a + b) | 0`), ARX Feistel 혼합(`a = (a + b) | 0; b = rotl(b, r) ^ a`), 콴들 스텝($\gcd(3, 256)=1$).
   - **빌드 타임 합성 & Boundary Melting**:
     - `createBuildPlan(buildSeed)`가 깊이 `D = 3..5`의 `DagPlan`을 조립하고, 인접 Atom 2~3개를 단일 JS 수식으로 인라인 퓨전해 `emitArm(ctx)`로 **시드마다 구조가 다른 JS AST**를 방출한다.
     - **플랜 sidecar**: `createBuildPlan` 결과는 와이어에 싣지 않고 `EmitRuntimeOptions.chaosPlans`/`VmRunOptions.chaosPlans`(`ReadonlyMap<engineId, unknown>`)로 주입한다. `CHAOS_JUMP`는 `hop.engine`의 플랜을 선택하고 standalone `_ch`는 방출 시 플랜을 클로저로 캡처한다.
     - `run(slots, s0, prog, plan)`은 동일 `DagPlan`을 TS로 실행한다. Atom별 구조적 전단사 증명 + 경계값(`0`, `1`, `-1`, `0x7fffffff`, `-0x80000000`, `0x55555555`) 및 10,000-벡터 왕복 테스트(`inv(fwd(x)) === x` && `fwd(inv(y)) === y`)로 정확성을 고정한다.
     - Taint Coupling: DAG 출력 레인이 최종 `out32`에 최소 1비트 이상 기여하도록 강제한다.

3. **Kerckhoffs Judo 경계 얽힘 ABI (`boundaryEntanglement: true`, `hardened` 전용)**:
   - `_ch(en, s, tk, sa, pg)`는 이미 전체 `SlotFile` `s`를 입력받고 재배치된 `SlotFile` `o`와 `out32`를 `{ s: o, o: out32 }`로 반환하므로 **새 ISA opcode가 필요 없다**.
   - **IRPass 후보 조건 (보수적 안전 가드)**:
     - 블록 `B`가 `MESH_JUMP(targetNode, targetBlock)`로 종료, `B ∉ hotBlocks`, `B`가 어떤 `try` 핸들러 범위에도 속하지 않음(`catch` 부분 관측 원천 차단).
     - `B.ops` 말미의 1~2개 명령이 순수 32비트 정수 연산(`ADD_I32`, `SUB_I32`, `BIT_XOR`)이고, 그 `dst`가 `MESH_JUMP` 전에 재기록되지 않음. **IR에는 `ROTL` op가 없으므로**(NodePass 슈퍼오퍼 융합 이후에만 등장) 후보에서 제외한다.
     - `IRPass`는 `B.ops`를 즉시 파괴하지 않고 `{ blockId, opCount, ops: HijackedEdgeOp[] }` 후보 사이드카만 첨부한다.
   - **EdgePass 커밋 & 원자적 폴백**:
     - 해당 엣지가 `supportsEntanglement: true`인 Engine `4`(`InvertibleDag`)로 배정되면, `EdgePass`는 `edgeKey`별 엔진 배정과 제거할 IR 연산 위치(`removeOps`)만 확정하고 **어셈블된 `node.code`를 사후 절단하지 않는다**. Stage 3b가 해당 함수의 `IRPass`/`NodePass`를 `removeOps`로 재실행한 뒤, 피연산자를 타깃 물리 슬롯(`π_B`)으로 변환해 `hop.prog` 꼬리에 `[u16 count][u32 expectedMask][(opTag u8, dst' u16, a' u16, b' u16)*]`로 직렬화한다.
     - Engine `4`는 ① `π_A → π_B` 슬롯 재배치(`o`) → ② `DagPlan` 순방향 실행(`out32` + 대수 마스크 `m32` 산출) → ③ `o[dst'] = (op(o[a'], o[b']) ^ m32 ^ expectedMask) | 0`으로 각 `HijackedEdgeOp`를 기록한다. `expectedMask`는 빌드 시 `DagPlan`에서 계산해 tail에 함께 실으며, 정상 경로에서는 `m32 === expectedMask`라 항등이고 헤더/tail이 어긋나면 비즈니스 결과가 오염된다. `dst' >= o.length`인 tail 엔트리는 건너뛴다. JS/IR의 `ADD_I32`/`SUB_I32`/`BIT_XOR`은 모든 피연산자에 `ToInt32`(`| 0`)를 적용하므로 비정수 입력에서도 시맨틱이 100% 보존된다(`BigInt`는 lowering 단계에서 `ADD_I32`로 내려가지 않음).
     - **2-pass 오케스트레이션**: `compileMeshModule`이 pass A(`rewrite → assemble → EdgePass`)에서 `edgeKey → 엔진 시퀀스`와 `removeOps`를 받는다. 커밋이 있으면 **원본 블록 id + op index** 기준 `removeOps`로 `rewriteMeshFunction`을 재실행하고(pass B), pass B의 `EdgePass`는 pass A의 `forcedEdgeEngines`를 강제해 동일 사이트·`CHAOS_JUMP` 타깃·`π_k`를 재현한다.
     - 재어셈블·재계획이 사이트·예산·엔진 배정을 재현하지 못하거나 비혼돈 또는 타 엔진으로 폴백되면 사이드카를 폐기하고 **pass A의 어셈블 결과와 원본 `B.ops`를 그대로 사용**한다(원자적 무손실 폴백, 어셈블된 코드의 사후 패치 금지).

---

### D30. `M3.3` 핫/콜드 분리 다형성 — 동적 슈퍼오퍼 · 핸들러 MBA · Fallthrough 병합 핸들러

> **구현 단위 (2026-12-04 확정)**: `M3.3a` 동적 슈퍼오퍼 → `M3.3b` 핸들러 MBA·병합 핸들러 → `M3.3c` standalone 벤치·`G-3` 게이트. 코드 전에 본 절과 `IR.md` §4.16을 먼저 확정·커밋하고, 각 단위는 `tsc`·영향 테스트·전체 스위트 배치 실행을 통과한 뒤 독립 커밋한다.

1. **핫 루프 동적 슈퍼오퍼 (`dynamicSuperops: true`, `balanced`/`hardened`)**:
   - **단일 소스 원칙 유지 (`DynamicSuperopTable`)**: 임시 논리 opcode id `128..135`(`MAX_DYNAMIC_SUPEROPS = 8`)는 영구 `OPS`에 추가하지 않고 `VmProgram.superops?: readonly DynamicSuperopSpec[]`에 정의한다.
     - `DynamicSuperopSpec = { id: 128..135, operands: readonly OperandKind[], steps: readonly { op: Opcode, dst: DynamicSuperopArg, inputs: readonly DynamicSuperopArg[] }[] }`.
     - `DynamicSuperopArg`는 바이트코드 피연산자(`operand`) 또는 핸들러 로컬 임시 변수(`temp`)를 가리킨다. 단일 사용 중간 레지스터는 `const _tN` 로컬로 접히고 직전 임시 변수를 소비하는 후행 `MOV`는 생성 스텝의 `dst`로 병합되어 바이트코드 폭과 `slots` read/write를 함께 줄인다. 같은 접힘 레이아웃은 여러 사이트에서 재사용한다.
   - **엔진별 전단사 치환**: `isa/maps.ts`의 `buildEngineMap`은 `128..135`를 포함한 256 전체 공간을 엔진·시드별 엄격 전단사로 치환한다(`dec` 모호성 `0`, 고정 `case 128..135` 비노출). `fast`는 맵을 만들지 않아 golden에 영향이 없다.
   - **사이트 마이닝 (IRPass, pass A 1회)**:
     - `block.isHotLoop` 블록 안에서만 순수 32비트 ALU(`ADD_I32`/`SUB_I32`/`MUL_I32`/`IMUL32`/`BIT_AND`/`BIT_OR`/`BIT_XOR`/`SHL`/`SHR`/`USHR`/`MOV`) 2~3개 연속 구간을 고른다.
     - 중간 `dst`는 함수 전체에서 정확히 1회만 읽혀야 한다(`countSlotReads`). 구간은 점프 타깃·핸들러 경계·`terminator`를 포함하지 않는다.
     - 정적 슈퍼오퍼(`ROTL`/`XOR_USHR`/`ADD_JMP`)와 겹치는 구간은 제외하고, `entangle` 납치 후보는 동적 사이트 내부 연산을 후보에서 뺀다.
     - 최대 8개 스펙. 동일 접힘 레이아웃은 같은 id로 재사용하고, 빈도·시드로 결정론적으로 선택한다.
     - 사이트 정체성은 `(blockId, 원본 op index, sourceOps)`다. pass B는 같은 `DynamicSuperopTable`을 고정 입력으로 받고 `removeOps`로 앞당겨진 인덱스만 재기준화한다. 재기준화된 구간이 `sourceOps`와 다르면 pass A로 원자적 폴백한다.
   - **단일 소스 확장 지점**: `instructionSize(op, superops?)`, `validateProgram(program, { superops })`, `relocateCode(code, delta, superops?)`, `permuteCode(code, permutation, superops?)`, `collectUsedOpcodes`/`analyzeProgram`(program의 `superops` 자동 조회), `runVm`(`program.superops` 또는 `VmRunOptions.superops`), `emitStandaloneRuntime`(`options.superops` 또는 program).
   - **Wire v5 무추가**: standalone은 융합 스텝을 인라인한 단일 물리 `case enc[id]:` 핸들러를 방출하므로 와이어에 `superops` 메타데이터가 없다. packed 런타임도 스펙을 `program.superops`에서 받아 클로저로 캡처한다. `runVm`은 `dec_e` 적용 후 논리 id가 superops에 있으면 스텝을 순차 실행해 100% 패리티를 유지한다.

2. **핸들러 수준 경량 MBA (`handlerMba: true`, `hardened`)**:
   - `ADD_I32`, `SUB_I32`, `BIT_XOR` 32비트 정수 핸들러로 엄격히 한정한다(`ADD_ANY` 미적용).
   - 검증된 32비트 선형 MBA 항등식 풀에서 `deriveSubSeed(seed, 'mba:<op>')`로 변형을 고르고, 피연산자 1회 로드 + 타입/`Int32` 가드로 `NaN`·`undefined`·소수·문자열·`BigInt`·부수효과 `valueOf`까지 네이티브 JS와 100% 동일 시맨틱을 유지한다.
   - 전 변형 × 경계값·강제 변환·시드 무작위 1,000쌍으로 비트 일치를 고정하고, `runVm`은 정규 시맨틱을 유지한다(방출 JS 전용 변이).

3. **콜드 패스 다기능 병합 핸들러 (`mergedHandlers: true`, `hardened`)**:
   - **전단사 ISA 보존 (`case` fallthrough 방식)**: `enc_e`는 모든 논리 opcode에 고유한 물리 id를 부여하는 **엄격한 전단사**를 유지한다(`dec_e` 모호성 `0`).
   - 엔진 `0`/`1`/`2`의 스칼라 opcode 중 **같은 피연산자 시그니처(`W,R,R`, `W,R`, `W,C`, `W`)** 2~3개를 골라 `case P_A: case P_B: { const _p = c[pc]; ... }` 하나의 공유 블록으로 방출한다. 병합된 `ADD_I32`/`SUB_I32`/`BIT_XOR`에도 MBA를 보존하며, 핫 루프는 인라인 동적 슈퍼오퍼 경로로 실행된다.
   - 병합 그룹과 팔 순서는 시드로 결정론적으로 선택한다.

---

### D31. 프리셋별 배분 및 `G-3` 검증 전략 (Standalone 벤치 · 정량 지표 정의)

| 기능 | `fast` | `balanced` | `hardened` |
| :--- | :---: | :---: | :---: |
| `engines` / `pi` / `integrity` / `seal` | ✗ | ✓ | ✓ |
| `isaPermutation` (엔진별 치환 `case`, `M3.1`) | ✗ | ✓ | ✓ |
| `keyBlinding` (문자열·키 블라인딩, `M3.1`) | ✗ | ✓ | ✓ |
| `chaos` 엔진 풀 (`M3.0`/`M3.2`) | ✗ | 1-hop (`braid`, `map-queue`, `combinator-spine`) | 1~3-hop (전 5종: + `gen-ping-pong`, `invertible-dag`) |
| `boundaryEntanglement` (Kerckhoffs Judo, `M3.2`) | ✗ | ✗ | ✓ |
| `dynamicSuperops` (핫 루프, `M3.3`) | ✗ | ✓ | ✓ |
| `handlerMba` / `mergedHandlers` (`M3.3`) | ✗ | ✗ | ✓ |
| 크기 상한 (`min+gzip`, 4픽스처) | literal golden 불변 | `≤ 12 KB` (목표 `≤ 10 KB`) | `≤ 20 KB` |

- **`G-3` 검증 체계**:
  1. **Standalone JS 성능 측정 경로 신설**: 기존 `measurePresetVm`은 인프로세스 `runVm`을 실행해 방출 JS 전용 최적화(동적 슈퍼오퍼·MBA·AST 변이)를 측정하지 못한다. `packages/bench`에 방출 standalone JS(`packaging: 'literal'`, `chaosPlans` 포함)를 단독 프로세스(`rounds=21`)에서 실행하고 실제 실행 VM 명령 수로 `nsPerOp`를 산출하는 `measureStandalonePreset` 경로를 추가해 `M3.3` 핫 루프 속도 개선을 실증한다. 결과는 `packages/bench` 리포트 JSON으로 커밋하며, CI는 (a) 동적 슈퍼오퍼 ON/OFF의 실행 명령 수 감소(≥10%)와 (b) `balanced`/`hardened` standalone/인프로세스 체크섬 일치를 단정한다. 벽시계 속도는 ON/OFF를 한 프로세스에서 교차 측정한 중앙값(`measureStandalonePair`)으로 리포트에 기록하고 5% 개선 목표를 그 값으로 판정한다(호스트 JIT·스케줄러 노이즈 때문에 CI 하드 게이트에서는 제외). 중간 레지스터 로컬 변수 접기 적용 후 `k-int-hash` 실행 명령 수 `-16.7%`·벽시계 `+5.1%`(`1.051x`), `k-array-scan` 벽시계 `+14.1%`(`1.141x`)를 달성했다.
  2. **정량 저항성 지표 정의**:
     - **2시드 AST 구조 유사도**: `seed: 1` vs `2`의 `hardened` 방출 JS를 `oxc-parser`로 파싱해 **3-노드 구조 슁글 `(parent.type, node.type, opOrCaseTag)` 멀티셋의 가중 Jaccard 유사도**(`|A ∩ B| / |A ∪ B|`)를 계산한다(전체 및 디스패처 구간 별도 보고). 실측(전체 `0.9402`, 디스패처 `0.9131`)을 기준으로 상한을 전체 `≤0.96`, 디스패처 `≤0.94`로 고정하고 CI에서 단정한다.
     - **Packed 섀넌 엔트로피**: base64 인코딩 이전 바이너리 페이로드 바이트에 대한 바이트 섀넌 엔트로피 $H = -\sum_{b=0}^{255} p_b \log_2 p_b$ (최대 `8.0 bits/byte`, 페이로드 `≥ 1 KB` 픽스처 기준 목표 `H ≥ 7.0`).
     - **평문 노출 0건**: `full` 모드 `literal`/`packed` 모두 `KEY_EXPOSURE_BASELINES` 노출 `[]`, `selective`는 VM 런타임·상수 풀 내부 노출 `[]`.
  3. **격리된 Tier 1 역난독화 회귀 스위트 (`packages/bench`)**: `webcrack`을 `packages/bench`의 격리 devDependency·별도 스크립트(`bench:deobf`)로 두어 `@vmify/core` 빌드/CI를 가볍게 유지하고, `M3.3` 종결 시점에 실행한 회귀 리포트(`reports/m33-deobf.json`)를 커밋한다(CI 게이트 제외). `synchrony`는 npm 배포판이 무관한 앱 데이터 패키지라 이번 코퍼스에서 제외하고, 실제 도구가 확인되면 같은 스크립트에 추가한다.
