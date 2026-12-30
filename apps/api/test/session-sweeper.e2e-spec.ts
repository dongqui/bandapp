import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { BillingChargeService } from "../src/modules/billing/billing-charge.service.js";
import { analysisCharges, bands, sessions, users } from "../src/infra/db/schema.js";
import { ANALYSIS_STALE_MS } from "../src/modules/sessions/sessions.service.js";
import { STALLED_ANALYSIS_MESSAGE, SessionSweeperService } from "../src/pipeline/worker/session-sweeper.service.js";
import { createTestDb, truncateAll } from "./db-util.js";

const H = 3600;
const NOW = new Date("2026-11-17T12:00:00Z");
const OLD = new Date(NOW.getTime() - ANALYSIS_STALE_MS - 1000);
const RECENT = new Date(NOW.getTime() - ANALYSIS_STALE_MS + 60_000);

type Status = (typeof sessions.$inferInsert)["status"];

// 가짜 DB는 where 조건을 보지 않는다 — 스위퍼가 어떤 행을 고르는지는 실제 Postgres로 확인한다.
describe("SessionSweeperService", () => {
  const db = createTestDb();
  const charges = new BillingChargeService(db);
  const sweeper = new SessionSweeperService(db, charges);
  let userId: string;
  let bandId: string;

  async function makeSession(status: Status, updatedAt: Date): Promise<string> {
    const [s] = await db
      .insert(sessions)
      .values({ bandId, createdBy: userId, title: "T", status, startedAt: new Date(), updatedAt })
      .returning({ id: sessions.id });
    return s!.id;
  }

  async function rowOf(id: string) {
    const [row] = await db.select().from(sessions).where(eq(sessions.id, id));
    return row!;
  }

  beforeEach(async () => {
    await truncateAll(db);
    const [u] = await db.insert(users).values({ displayName: "O" }).returning({ id: users.id });
    userId = u!.id;
    const [b] = await db.insert(bands).values({ name: "B" }).returning({ id: bands.id });
    bandId = b!.id;
  });

  it("오래된 analyzing만 failed로 바꾸고 사유를 남긴다", async () => {
    const stale = await makeSession("analyzing", OLD);
    const fresh = await makeSession("analyzing", RECENT);
    const statuses = ["ready", "failed", "waiting_for_time", "uploading"] as const;
    const others: string[] = [];
    for (const s of statuses) others.push(await makeSession(s, OLD));

    expect(await sweeper.sweepOnce(NOW)).toEqual([stale]);

    expect(await rowOf(stale)).toMatchObject({ status: "failed", analysisError: STALLED_ANALYSIS_MESSAGE, updatedAt: NOW });
    expect(await rowOf(fresh)).toMatchObject({ status: "analyzing", updatedAt: RECENT });
    for (const [i, id] of others.entries()) {
      expect(await rowOf(id)).toMatchObject({ status: statuses[i], updatedAt: OLD });
    }
  });

  it("정확히 기준 시간만큼 지난 세션은 아직 건드리지 않는다", async () => {
    const edge = await makeSession("analyzing", new Date(NOW.getTime() - ANALYSIS_STALE_MS));
    expect(await sweeper.sweepOnce(NOW)).toEqual([]);
    expect((await rowOf(edge)).status).toBe("analyzing");
  });

  it("예약이 있던 세션은 시간이 밴드로 돌아온다", async () => {
    const sid = await makeSession("analyzing", NOW);
    expect(await charges.reserve(sid, bandId, 2 * H)).toMatchObject({ ok: true });
    await db.update(sessions).set({ updatedAt: OLD }).where(eq(sessions.id, sid));

    expect(await sweeper.sweepOnce(NOW)).toEqual([sid]);

    const [band] = await db.select().from(bands).where(eq(bands.id, bandId));
    expect(band!.freeUsedSec).toBe(0);
    const [c] = await db.select().from(analysisCharges).where(eq(analysisCharges.sessionId, sid));
    expect(c!.state).toBe("refunded");
  });

  it("예약 행이 없는 세션도 실패 처리된다", async () => {
    const sid = await makeSession("analyzing", OLD);
    expect(await sweeper.sweepOnce(NOW)).toEqual([sid]);
    expect((await rowOf(sid)).status).toBe("failed");
    expect(await db.select().from(analysisCharges)).toHaveLength(0);
  });

  it("이미 charged인 예약은 되돌리지 않는다", async () => {
    // 워커가 ready와 charged를 한 트랜잭션으로 커밋하므로 정상 경로에서는 생기지 않는 조합이다.
    // 그래도 스위퍼가 확정된 차감을 건드리지 않는다는 것은 고정해 둔다.
    const sid = await makeSession("analyzing", NOW);
    await charges.reserve(sid, bandId, H);
    await charges.commit(sid);
    await db.update(sessions).set({ updatedAt: OLD }).where(eq(sessions.id, sid));

    await sweeper.sweepOnce(NOW);

    const [band] = await db.select().from(bands).where(eq(bands.id, bandId));
    expect(band!.freeUsedSec).toBe(H);
    const [c] = await db.select().from(analysisCharges).where(eq(analysisCharges.sessionId, sid));
    expect(c!.state).toBe("charged");
  });

  it("환불이 빠진 채 failed로 남은 예약은 다음 회차에 돌려준다", async () => {
    // 지난 회차나 워커 실패 경로에서 환불이 실패한 상황 — 세션은 이미 failed라 UPDATE에는 걸리지 않는다.
    const sid = await makeSession("analyzing", NOW);
    await charges.reserve(sid, bandId, 2 * H);
    await db.update(sessions).set({ status: "failed" }).where(eq(sessions.id, sid));

    expect(await sweeper.sweepOnce(NOW)).toEqual([]);

    const [band] = await db.select().from(bands).where(eq(bands.id, bandId));
    expect(band!.freeUsedSec).toBe(0);
    const [c] = await db.select().from(analysisCharges).where(eq(analysisCharges.sessionId, sid));
    expect(c!.state).toBe("refunded");
  });

  it("진행 중인 분석의 예약은 건드리지 않는다", async () => {
    const sid = await makeSession("analyzing", RECENT);
    await charges.reserve(sid, bandId, 2 * H);

    await sweeper.sweepOnce(NOW);

    const [c] = await db.select().from(analysisCharges).where(eq(analysisCharges.sessionId, sid));
    expect(c!.state).toBe("reserved");
  });

  it("refund(onlyIfSessionFailed)는 retry로 다시 analyzing이 된 세션의 예약을 돌려주지 않는다", async () => {
    const sid = await makeSession("analyzing", NOW);
    await charges.reserve(sid, bandId, 2 * H);

    await charges.refund(sid, { onlyIfSessionFailed: true });
    const [kept] = await db.select().from(analysisCharges).where(eq(analysisCharges.sessionId, sid));
    expect(kept!.state).toBe("reserved");

    await db.update(sessions).set({ status: "failed" }).where(eq(sessions.id, sid));
    await charges.refund(sid, { onlyIfSessionFailed: true });
    const [gone] = await db.select().from(analysisCharges).where(eq(analysisCharges.sessionId, sid));
    expect(gone!.state).toBe("refunded");
  });

  it("두 번 돌려도 두 번째는 아무것도 하지 않는다", async () => {
    const sid = await makeSession("analyzing", OLD);
    expect(await sweeper.sweepOnce(NOW)).toEqual([sid]);
    expect(await sweeper.sweepOnce(new Date(NOW.getTime() + 2 * ANALYSIS_STALE_MS))).toEqual([]);
  });
});
