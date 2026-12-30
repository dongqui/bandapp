import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GeminiService } from "../src/pipeline/analysis/gemini.service.js";
import { BillingChargeService } from "../src/modules/billing/billing-charge.service.js";
import { analysisCharges, analysisRuns, bands, recordings, sessions, users } from "../src/infra/db/schema.js";
import { ANALYSIS_STALE_MS } from "../src/modules/sessions/sessions.service.js";
import type { StorageService } from "../src/infra/storage/storage.service.js";
import type { FfmpegRunner } from "../src/pipeline/worker/ffmpeg.js";
import { SessionAnalysisService } from "../src/pipeline/worker/session-analysis.service.js";
import { STALLED_ANALYSIS_MESSAGE, SessionSweeperService } from "../src/pipeline/worker/session-sweeper.service.js";
import { createTestDb, truncateAll } from "./db-util.js";

type Status = (typeof sessions.$inferInsert)["status"];

// 분석 서비스와 스위퍼가 엇갈리는 순서를 실제 Postgres로 본다 — 단위 테스트의 가짜 DB는 where 조건을 보지 않는다.
// 저장소·ffmpeg·Gemini만 가짜고, 각 단계에 끼워 넣는 훅으로 "그 사이에 스위퍼가 돈다"를 재현한다.
describe("SessionAnalysisService × SessionSweeperService", () => {
  const db = createTestDb();
  const charges = new BillingChargeService(db);
  const sweeper = new SessionSweeperService(db, charges);
  let userId: string;
  let bandId: string;
  let tmp: string;

  async function makeSession(status: Status, updatedAt: Date, analysisError: string | null = null): Promise<string> {
    const [s] = await db
      .insert(sessions)
      .values({ bandId, createdBy: userId, title: "T", status, analysisError, startedAt: new Date(), updatedAt })
      .returning({ id: sessions.id });
    await db.insert(recordings).values({ sessionId: s!.id, objectKey: "k", contentType: "audio/mp4", sizeBytes: 1, uploadId: "u", partSize: 1, partCount: 1 });
    return s!.id;
  }

  async function rowOf(id: string) {
    const [row] = await db.select().from(sessions).where(eq(sessions.id, id));
    return row!;
  }

  async function chargeOf(id: string) {
    const [row] = await db.select().from(analysisCharges).where(eq(analysisCharges.sessionId, id));
    return row;
  }

  function service(hooks: { onDownload?: () => Promise<void>; onAnalyze?: () => Promise<void> } = {}) {
    const downloads: string[] = [];
    const storage = {
      downloadToFile: async (key: string) => {
        downloads.push(key);
        await hooks.onDownload?.();
      },
      putFile: async () => undefined,
      deleteObjects: async () => undefined,
      listKeys: async () => [],
    } as unknown as StorageService;
    const ffmpeg: FfmpegRunner = {
      probeDurationMs: async () => 60_000,
      cut: async () => undefined,
      peaks: async () => new Uint8Array(3000),
    };
    const gemini = {
      analyzeFile: async () => {
        await hooks.onAnalyze?.();
        return [];
      },
    } as unknown as GeminiService;
    return { svc: new SessionAnalysisService(db, storage, gemini, ffmpeg, charges, tmp, 0), downloads };
  }

  const old = () => new Date(Date.now() - ANALYSIS_STALE_MS - 60_000);

  beforeEach(async () => {
    await truncateAll(db);
    tmp = mkdtempSync(join(tmpdir(), "bandapp-e2e-"));
    const [u] = await db.insert(users).values({ displayName: "O" }).returning({ id: users.id });
    userId = u!.id;
    const [b] = await db.insert(bands).values({ name: "B" }).returning({ id: bands.id });
    bandId = b!.id;
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("큐에서 오래 기다린 세션도 받는 순간부터는 멈춘 것으로 보지 않는다", async () => {
    const sid = await makeSession("analyzing", old());
    let sweptDuringDownload: string[] | undefined;
    const { svc } = service({
      onDownload: async () => {
        sweptDuringDownload = await sweeper.sweepOnce();
      },
    });

    await svc.run(sid);

    expect(sweptDuringDownload).toEqual([]);
    expect((await rowOf(sid)).status).toBe("ready");
    expect((await chargeOf(sid))!.state).toBe("charged");
  });

  it("실행 기록이 남고, 세션이 지워져도 기록은 남는다 (2026-11-18 스펙)", async () => {
    const sid = await makeSession("analyzing", new Date());
    await service().svc.run(sid);

    const [run] = await db.select().from(analysisRuns);
    expect(run).toMatchObject({ sessionId: sid, outcome: "ready", audioMs: 60_000, chunkCount: 1, geminiCalls: 0, inputTokens: 0 });
    expect(run!.wallMs).toBeGreaterThanOrEqual(0);

    await db.delete(sessions).where(eq(sessions.id, sid));
    const [kept] = await db.select().from(analysisRuns);
    expect(kept).toMatchObject({ id: run!.id, sessionId: null });
  });

  it("스위퍼가 실패 처리한 세션은 메시지가 도착하면 되살려 끝까지 분석한다", async () => {
    const sid = await makeSession("analyzing", old());
    expect(await sweeper.sweepOnce()).toEqual([sid]);
    expect(await rowOf(sid)).toMatchObject({ status: "failed", analysisError: STALLED_ANALYSIS_MESSAGE });

    await service().svc.run(sid);

    expect(await rowOf(sid)).toMatchObject({ status: "ready", analysisError: null });
    expect((await chargeOf(sid))!.state).toBe("charged");
  });

  it("다른 이유로 failed이거나 analyzing이 아닌 세션은 집지 않는다", async () => {
    const failed = await makeSession("failed", new Date(), "gemini down");
    const ready = await makeSession("ready", new Date());
    const waiting = await makeSession("waiting_for_time", new Date());
    const { svc, downloads } = service();

    for (const id of [failed, ready, waiting]) await svc.run(id);

    expect(downloads).toEqual([]);
    expect(await rowOf(failed)).toMatchObject({ status: "failed", analysisError: "gemini down" });
    expect((await rowOf(ready)).status).toBe("ready");
    expect((await rowOf(waiting)).status).toBe("waiting_for_time");
  });

  it("예약한 뒤 분석 도중에 실패 처리되면, 뒤늦게 끝난 실행이 예약을 돌려주고 결과를 버린다", async () => {
    const sid = await makeSession("analyzing", new Date());
    const { svc } = service({
      // 스위퍼의 UPDATE만 커밋되고 환불은 빠진 최악의 경우를 흉내 낸다.
      onAnalyze: async () => {
        await db.update(sessions).set({ status: "failed", analysisError: STALLED_ANALYSIS_MESSAGE }).where(eq(sessions.id, sid));
      },
    });

    await svc.run(sid);

    expect(await rowOf(sid)).toMatchObject({ status: "failed", takeCount: 0 });
    expect((await chargeOf(sid))!.state).toBe("refunded");
    const [band] = await db.select().from(bands).where(eq(bands.id, bandId));
    expect(band!.freeUsedSec).toBe(0);
  });
});
