import type { BillingChargeService } from "../../modules/billing/billing-charge.service.js";
import type { Db } from "../../infra/db/db.module.js";
import { STALLED_ANALYSIS_MESSAGE, SWEEP_INTERVAL_MS, SessionSweeperService } from "./session-sweeper.service.js";

/**
 * update → set → where → returning 체인과, 환불 대상을 찾는 select 체인만 흉내 낸다.
 * `leftovers`는 회차마다 "failed인데 예약이 남은 세션" 조회가 돌려줄 id들. 어떤 행이 걸리는지는 e2e(실 Postgres)가 본다.
 */
function fakeDb(results: Array<string[] | Error | Promise<string[]>>, leftovers: string[][] = []) {
  const sets: Array<Record<string, unknown>> = [];
  const db = {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: async () => (leftovers.shift() ?? []).map((id) => ({ id })),
        }),
      }),
    }),
    update: () => ({
      set: (v: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            sets.push(v);
            const next = results.shift() ?? [];
            if (next instanceof Error) throw next;
            return (await next).map((id) => ({ id }));
          },
        }),
      }),
    }),
  };
  return { db: db as unknown as Db, sets };
}

function fakeCharges(failFor: string[] = []) {
  const refunds: string[] = [];
  const charges = {
    refund: async (sessionId: string) => {
      refunds.push(sessionId);
      if (failFor.includes(sessionId)) throw new Error(`refund failed: ${sessionId}`);
    },
  } as unknown as BillingChargeService;
  return { charges, refunds };
}

describe("SessionSweeperService", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("실패 처리한 세션 id를 돌려주고, 예약이 남은 failed 세션을 환불한다", async () => {
    const { db, sets } = fakeDb([["a", "b"]], [["a", "b"]]);
    const { charges, refunds } = fakeCharges();
    const now = new Date("2026-11-17T12:00:00Z");
    expect(await new SessionSweeperService(db, charges).sweepOnce(now)).toEqual(["a", "b"]);
    expect(refunds).toEqual(["a", "b"]);
    expect(sets).toEqual([{ status: "failed", analysisError: STALLED_ANALYSIS_MESSAGE, updatedAt: now }]);
  });

  it("이번 회차에 실패 처리한 세션이 없어도, 예약이 남은 failed 세션은 환불한다", async () => {
    const { db } = fakeDb([[]], [["old"]]);
    const { charges, refunds } = fakeCharges();
    expect(await new SessionSweeperService(db, charges).sweepOnce()).toEqual([]);
    expect(refunds).toEqual(["old"]);
  });

  it("환불 하나가 실패해도 나머지를 처리한다", async () => {
    const { db } = fakeDb([["a", "b"]], [["a", "b"]]);
    const { charges, refunds } = fakeCharges(["a"]);
    expect(await new SessionSweeperService(db, charges).sweepOnce()).toEqual(["a", "b"]);
    expect(refunds).toEqual(["a", "b"]);
  });

  it("start: 바로 한 번, 그 뒤 주기마다 돈다", async () => {
    vi.useFakeTimers();
    const { db, sets } = fakeDb([]);
    const sweeper = new SessionSweeperService(db, fakeCharges().charges);
    sweeper.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);
    expect(sets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);
    expect(sets).toHaveLength(3);
    sweeper.stop();
  });

  it("한 회차가 실패해도 다음 주기는 돈다", async () => {
    vi.useFakeTimers();
    const { db } = fakeDb([new Error("db down"), ["a"]], [["a"]]);
    const { charges, refunds } = fakeCharges();
    const sweeper = new SessionSweeperService(db, charges);
    sweeper.start(1000);
    await vi.advanceTimersByTimeAsync(0);
    expect(refunds).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(refunds).toEqual(["a"]);
    sweeper.stop();
  });

  it("앞 회차가 끝나지 않았으면 건너뛴다", async () => {
    vi.useFakeTimers();
    let release: (ids: string[]) => void = () => undefined;
    const slow = new Promise<string[]>((resolve) => {
      release = resolve;
    });
    const { db, sets } = fakeDb([slow]);
    const sweeper = new SessionSweeperService(db, fakeCharges().charges);
    sweeper.start(1000);
    await vi.advanceTimersByTimeAsync(3000);
    // 첫 회차가 아직 returning에서 대기 중 — 그 사이 세 번의 주기는 건너뛰어야 한다.
    expect(sets).toHaveLength(1);
    release([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sets).toHaveLength(2);
    sweeper.stop();
  });

  it("stop 뒤에는 돌지 않는다", async () => {
    vi.useFakeTimers();
    const { db, sets } = fakeDb([]);
    const sweeper = new SessionSweeperService(db, fakeCharges().charges);
    sweeper.start(1000);
    await vi.advanceTimersByTimeAsync(0);
    sweeper.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sets).toHaveLength(1);
  });

  it("start를 두 번 불러도 타이머는 하나다", async () => {
    vi.useFakeTimers();
    const { db, sets } = fakeDb([]);
    const sweeper = new SessionSweeperService(db, fakeCharges().charges);
    sweeper.start(1000);
    sweeper.start(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sets).toHaveLength(2);
    sweeper.stop();
  });
});
