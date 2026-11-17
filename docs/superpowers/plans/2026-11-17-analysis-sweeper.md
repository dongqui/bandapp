# 멈춘 분석 스위퍼 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `analyzing`에 1시간 동안 진전 없이 멈춘 세션을 워커가 5분마다 찾아 `failed`로 돌리고 예약 시간을 환불한다.

**Architecture:** 워커 프로세스 안의 `SessionSweeperService`가 조건부 UPDATE … RETURNING 한 문장으로 멈춘 세션을 실패 처리하고, 돌려받은 id마다 `BillingChargeService.refund`를 부른다. 분석 서비스는 청크·take 하나가 끝날 때마다 `sessions.updatedAt`을 갱신해 "진전 없음"의 기준을 만든다.

**Tech Stack:** NestJS 워커(`apps/api`), drizzle-orm + Postgres, vitest (단위 `*.spec.ts`, 실 Postgres `test/*.e2e-spec.ts`).

**Spec:** `docs/superpowers/specs/2026-11-17-analysis-sweeper-design.md`

## Global Constraints

- 기준 시간은 `apps/api/src/sessions/sessions.service.ts`의 `ANALYSIS_STALE_MS`(1시간)를 import해 쓴다. 새 상수를 만들지 않는다.
- 스위프 주기 5분 (`SWEEP_INTERVAL_MS = 5 * 60 * 1000`).
- `analysisError` 문구: `분석이 오래 멈춰 있어 중단했어요. 다시 시도해 주세요.`
- 세션 상태를 바꾸는 모든 UPDATE는 `status = 'analyzing'` 조건을 붙인다.
- 마이그레이션 없음. 새 의존성 없음 (`@nestjs/schedule`을 들이지 않고 `setInterval`을 쓴다).
- 코드 주석은 한국어, 기존 파일의 문체를 따른다.
- 명령은 `apps/api`에서 실행한다. e2e는 로컬 Postgres(docker compose)가 떠 있어야 한다.

## Review Focus

1. 스위프 도중 DB가 죽는다 → 그 회차만 실패하고 다음 주기는 돈다. unhandled rejection으로 워커가 죽지 않는다. (Task 1)
2. 한 세션의 환불이 실패한다 → 나머지 세션은 계속 처리한다. (Task 1)
3. 예약 행이 없는 세션(큐에 못 들어가 예약 전에 멈춤) → 실패 처리만 되고 환불은 아무 일도 하지 않는다. (Task 1)
4. 앞 회차가 주기보다 오래 걸린다 → 겹쳐 돌지 않고 건너뛴다. (Task 1)
5. 진행 표시 UPDATE가 실패한다 → 분석은 계속된다. (Task 2)

---

### Task 1: SessionSweeperService

**Files:**
- Create: `apps/api/src/worker/session-sweeper.service.ts`
- Test: `apps/api/test/session-sweeper.e2e-spec.ts` (실 Postgres), `apps/api/src/worker/session-sweeper.service.spec.ts` (단위)

**Interfaces:**
- Consumes: `Db`, `BillingChargeService.refund(sessionId: string): Promise<void>`, `ANALYSIS_STALE_MS`
- Produces:
  - `export const SWEEP_INTERVAL_MS = 5 * 60 * 1000`
  - `export const STALLED_ANALYSIS_MESSAGE = "분석이 오래 멈춰 있어 중단했어요. 다시 시도해 주세요."`
  - `class SessionSweeperService { constructor(db: Db, charges: BillingChargeService); sweepOnce(now?: Date): Promise<string[]>; start(intervalMs?: number): void; stop(): void }` — `sweepOnce`는 실패 처리한 세션 id 목록을 돌려준다.
  - `export const sessionSweeperServiceProvider: Provider` (inject `DB`, `BillingChargeService`)

- [ ] **Step 1: e2e 테스트 작성** — `billing-charge.e2e-spec.ts`의 `createTestDb`/`truncateAll`/`beforeEach` 패턴을 따른다. 세션은 `updatedAt`을 직접 지정해 넣는다.

```ts
const NOW = new Date("2026-11-17T12:00:00Z");
const old = new Date(NOW.getTime() - ANALYSIS_STALE_MS - 1000);
const recent = new Date(NOW.getTime() - ANALYSIS_STALE_MS + 60_000);

it("오래된 analyzing만 failed로 바꾸고 사유를 남긴다", async () => {
  const stale = await makeSession("analyzing", old);
  const fresh = await makeSession("analyzing", recent);
  const others = await Promise.all((["ready", "failed", "waiting_for_time", "uploading"] as const).map((s) => makeSession(s, old)));
  expect(await sweeper.sweepOnce(NOW)).toEqual([stale]);
  expect(await rowOf(stale)).toMatchObject({ status: "failed", analysisError: STALLED_ANALYSIS_MESSAGE });
  expect((await rowOf(fresh)).status).toBe("analyzing");
  // others는 status도 updatedAt도 그대로
});

it("예약이 있던 세션은 시간이 밴드로 돌아온다", async () => {
  const sid = await makeSession("analyzing", NOW);
  await charges.reserve(sid, bandId, 2 * 3600);          // freeUsedSec = 7200
  await db.update(sessions).set({ updatedAt: old }).where(eq(sessions.id, sid));
  await sweeper.sweepOnce(NOW);
  // bands.freeUsedSec === 0, analysis_charges.state === "refunded"
});

it("예약 행이 없는 세션도 실패 처리된다", ...);          // Review Focus 3
it("두 번 돌려도 두 번째는 빈 배열", ...);
```

- [ ] **Step 2: 실패 확인** — `pnpm vitest run --config ./vitest.config.e2e.ts test/session-sweeper.e2e-spec.ts` → 모듈 없음으로 FAIL.

- [ ] **Step 3: `sweepOnce` 구현** — `db.update(sessions).set({ status: "failed", analysisError, updatedAt: now }).where(and(eq(status,"analyzing"), lt(updatedAt, cutoff))).returning({ id })` 한 문장, 이어서 id마다 `refund`를 try/catch로 감싸 오류 로그. 실패 처리한 수가 1 이상이면 warn 로그.

- [ ] **Step 4: e2e 통과 확인** — 같은 명령, PASS.

- [ ] **Step 5: 단위 테스트 작성** — 가짜 `db`(update→set→where→returning 체인)와 가짜 `charges`.

```ts
it("환불 하나가 실패해도 나머지를 처리한다", ...);        // refund가 "a"에서 throw → 호출 목록 ["a","b"], 반환 ["a","b"]
it("start: 즉시 한 번, 그 뒤 주기마다 sweepOnce를 부른다", ...);   // vi.useFakeTimers
it("sweepOnce가 reject해도 다음 주기는 돈다", ...);       // Review Focus 1 — unhandled rejection 없음
it("앞 회차가 끝나지 않았으면 건너뛴다", ...);            // Review Focus 4
it("stop 뒤에는 돌지 않는다", ...);
```

- [ ] **Step 6: `start`/`stop` 구현** — `start(intervalMs = SWEEP_INTERVAL_MS)`: 즉시 한 번 실행 후 `setInterval`. 실행은 `running` 플래그로 겹침을 막고 `.catch`로 오류 로그. 타이머는 `unref()`해 종료를 막지 않는다. `stop()`은 `clearInterval`.

- [ ] **Step 7: 단위 통과 확인** — `pnpm vitest run src/worker/session-sweeper.service.spec.ts` PASS.

- [ ] **Step 8: Commit** — `feat(worker): sweep sessions stuck in analyzing and refund their reservation`

---

### Task 2: 분석 진행 표시

**Files:**
- Modify: `apps/api/src/worker/session-analysis.service.ts`
- Test: `apps/api/src/worker/session-analysis.service.spec.ts`

**Interfaces:**
- Produces: `private async touch(sessionId: string): Promise<void>` — `sessions.updatedAt = now`를 `status = 'analyzing'` 조건으로 갱신, 실패는 warn 로그 후 삼킨다.

- [ ] **Step 1: 실패하는 테스트 작성** — 기존 `fakeDb`의 `state.updates`를 쓴다. `updatedAt`만 든 갱신(키가 `updatedAt` 하나)을 진행 표시로 센다.

```ts
it("청크와 take가 하나 끝날 때마다 updatedAt을 갱신한다", ...);   // 청크 2개·take 3개 → 진행 표시 5회
it("진행 표시 갱신이 실패해도 분석은 ready로 끝난다", ...);       // Review Focus 5 — fakeDb에 failTouch 옵션 추가
```

- [ ] **Step 2: 실패 확인** — `pnpm vitest run src/worker/session-analysis.service.spec.ts`

- [ ] **Step 3: 구현** — `run()`의 청크 루프에서 `analyzeChunk` 뒤, take 루프에서 `putFile` 뒤에 `await this.touch(sessionId)`.

- [ ] **Step 4: 통과 확인** — 같은 명령, 기존 테스트 포함 전부 PASS. `guardedWhereCalls`·`updates` 개수를 세는 기존 단언이 깨지면 진행 표시를 뺀 수로 고친다.

- [ ] **Step 5: Commit** — `feat(worker): bump session updatedAt as analysis progresses`

---

### Task 3: 워커에 연결, 문서 정리

**Files:**
- Modify: `apps/api/src/worker/worker.module.ts` (provider 등록), `apps/api/src/worker.main.ts`
- Modify: `apps/api/src/sessions/sessions.service.ts` (`ANALYSIS_STALE_MS` 주석 — 이제 "진전 없이 1시간"이고 스위퍼도 같은 값을 쓴다)
- Modify: `docs/backlog.md` (운영 절의 analyzing 스위퍼 항목 삭제, 재컷 스위퍼 항목은 유지), `docs/issues/2026-11-17-pre-launch.md` (PL-1 체크·결정 기록)

**Interfaces:**
- Consumes: Task 1의 `SessionSweeperService.start()/stop()`, `sessionSweeperServiceProvider`

- [ ] **Step 1:** `worker.module.ts` providers에 `sessionSweeperServiceProvider` 추가.
- [ ] **Step 2:** `worker.main.ts` — `consumer.start()` 전에 `sweeper.start()`, `shutdown`에서 `sweeper.stop()`.
- [ ] **Step 3:** 검증 — `pnpm build` 성공, `pnpm lint` 경고 없음, `pnpm test` (단위 + e2e 전체) PASS.
- [ ] **Step 4:** 로컬 워커로 실제 동작 확인 — DB에서 세션 하나를 `status='analyzing'`, `updated_at = now() - interval '2 hours'`로 만들고 워커를 띄워 로그와 행이 `failed`로 바뀌는지 본다.
- [ ] **Step 5:** 문서 수정.
- [ ] **Step 6: Commit** — `feat(worker): run the session sweeper in the worker process` + 문서는 `docs:` 커밋으로 분리.
