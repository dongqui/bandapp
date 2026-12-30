import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TakeCandidate } from "@bandapp/types";
import type { BillingChargeService, ReserveResult } from "../../modules/billing/billing-charge.service.js";
import { planChunks } from "../analysis/chunking.js";
import type { GeminiService } from "../analysis/gemini.service.js";
import type { Db } from "../../infra/db/db.module.js";
import { analysisRuns } from "../../infra/db/schema.js";
import type { StorageService } from "../../infra/storage/storage.service.js";
import type { FfmpegRunner } from "./ffmpeg.js";
import { SessionAnalysisService } from "./session-analysis.service.js";
import { STALLED_ANALYSIS_MESSAGE } from "./session-sweeper.service.js";

const MIN = 60_000;

function fakeCharges(result: ReserveResult = { ok: true, alreadyCharged: false }) {
  const calls = { reserve: [] as Array<{ sessionId: string; bandId: string; needSec: number }>, commit: [] as string[], commitTx: [] as unknown[], refund: [] as string[], refundOpts: [] as unknown[] };
  const charges = {
    reserve: async (sessionId: string, bandId: string, needSec: number) => { calls.reserve.push({ sessionId, bandId, needSec }); return result; },
    commit: async (sessionId: string, tx?: unknown) => { calls.commit.push(sessionId); calls.commitTx.push(tx); },
    refund: async (sessionId: string, opts?: unknown) => { calls.refund.push(sessionId); calls.refundOpts.push(opts); },
  } as unknown as BillingChargeService;
  return { charges, calls };
}

/** 진행 표시 갱신 — updatedAt 하나만 바꾼다 (2026-11-17 스펙). */
function isTouch(v: Record<string, unknown>): boolean {
  return Object.keys(v).length === 1 && "updatedAt" in v;
}

/**
 * drizzle 대신 이 서비스가 쓰는 최소 표면만 흉내 낸다.
 * `staleOnReady`는 중복 전달 경합 테스트용 — true면 마무리 트랜잭션의 ready 갱신이 0행을 반환해서
 * (다른 워커가 먼저 세션을 처리한 상황을 흉내 냄) 서비스가 트랜잭션을 롤백해야 한다.
 */
function fakeDb(
  session: { id: string; bandId: string; status: string; analysisError?: string } | undefined,
  recording = { objectKey: "bands/b/sessions/s/original.m4a" },
  opts: { staleOnReady?: boolean; failReadyTx?: boolean; failTouch?: boolean; failRunRecord?: boolean } = {},
) {
  const state = {
    session,
    updates: [] as Array<Record<string, unknown>>,
    // run() 초입의 집기(claim)는 updates와 따로 센다 — 어떤 행이 집히는지(where)는 e2e가 실 Postgres로 본다.
    claims: 0,
    runs: [] as Array<Record<string, unknown>>,
    insertedTakes: [] as Array<Record<string, unknown>>,
    deletedTakes: 0,
    existingTakes: [{ objectKey: "bands/b/sessions/s/takes/old.m4a" }],
    // and(eq(id,...), eq(status,"analyzing")) 가드가 실제로 걸렸는지만 센다 — SQL 조건 자체는 검사하지 않는다.
    guardedWhereCalls: 0,
    lastTx: undefined as unknown,
  };

  function mutators(pushInsert: (rows: Record<string, unknown>[]) => void) {
    return {
      update: () => ({
        set: (v: Record<string, unknown>) => ({
          where: (_cond: unknown) => {
            if (v.status === "analyzing") {
              state.claims += 1;
              const s = state.session;
              const claimable = s !== undefined && (s.status === "analyzing" || (s.status === "failed" && s.analysisError === STALLED_ANALYSIS_MESSAGE));
              return { returning: async () => (claimable ? [{ bandId: s.bandId }] : []) };
            }
            state.updates.push(v);
            state.guardedWhereCalls += 1;
            // 진행 표시(updatedAt만 든 갱신)만 골라 실패시킨다 — 분석이 그래도 끝까지 가는지 본다.
            const rejects = opts.failTouch === true && isTouch(v);
            return {
              // drizzle의 QueryPromise는 .returning() 없이 await해도 동작한다 — thenable로 흉내 낸다.
              then: (resolve: (v: undefined) => void, reject: (e: Error) => void) => (rejects ? reject(new Error("touch failed")) : resolve(undefined)),
              returning: async () => (v.status === "ready" && opts.staleOnReady ? [] : [{ id: session?.id }]),
            };
          },
        }),
      }),
      delete: () => ({ where: async () => { state.deletedTakes += 1; } }),
      insert: (table: unknown) => ({
        values: async (rows: Record<string, unknown>[] | Record<string, unknown>) => {
          // 실행 기록(analysis_runs)은 take insert와 따로 모은다 (2026-11-18 스펙).
          if (table === analysisRuns) {
            if (opts.failRunRecord) throw new Error("run record failed");
            state.runs.push(rows as Record<string, unknown>);
            return;
          }
          pushInsert(rows as Record<string, unknown>[]);
        },
      }),
    };
  }

  const db = {
    query: {
      sessions: { findFirst: async () => state.session },
      recordings: { findFirst: async () => recording },
      takes: { findMany: async () => state.existingTakes },
    },
    ...mutators((rows) => state.insertedTakes.push(...rows)),
    transaction: async (fn: (tx: unknown) => Promise<void>) => {
      // 트랜잭션 안에서의 insert는 버퍼에 쌓아 두고, fn이 성공했을 때만 state에 커밋한다 — throw하면
      // 버려져서 실제 롤백을 흉내 낸다.
      const buffered: Record<string, unknown>[] = [];
      const tx = mutators((rows) => buffered.push(...rows));
      state.lastTx = tx;
      await fn(tx);
      if (opts.failReadyTx) throw new Error("tx commit failed");
      state.insertedTakes.push(...buffered);
    },
  };
  return { db: db as unknown as Db, state };
}

function fakeStorage(orphanKeys: string[] = ["bands/b/sessions/s/takes/orphan.m4a"], opts: { failPutKeys?: string[] } = {}) {
  const calls = {
    downloads: [] as string[],
    puts: [] as string[],
    putTypes: [] as string[],
    // 사이드카는 워커가 실제로 파일을 쓰므로 업로드 시점의 본문을 남겨 헤더를 검증한다. take 컷은 가짜 ffmpeg가 파일을 안 만든다.
    putBodies: new Map<string, Buffer>(),
    deleted: [] as string[],
    listedPrefixes: [] as string[],
  };
  const storage = {
    downloadToFile: async (key: string) => { calls.downloads.push(key); },
    putFile: async (key: string, path: string, contentType: string) => {
      if (opts.failPutKeys?.includes(key)) throw new Error(`put failed: ${key}`);
      calls.puts.push(key);
      calls.putTypes.push(contentType);
      if (existsSync(path)) calls.putBodies.set(key, readFileSync(path));
    },
    deleteObjects: async (keys: string[]) => { calls.deleted.push(...keys); },
    listKeys: async (prefix: string) => { calls.listedPrefixes.push(prefix); return orphanKeys; },
  } as unknown as StorageService;
  return { storage, calls };
}

/**
 * 가짜 ffmpeg. peaks는 10분 지점에서 0→255로 뛰는 계단 함수를 돌려준다 — 램프(i % 256)로는 어떤
 * 구간을 슬라이스해도 값이 나오니 per-take 슬라이싱이 실제로 startMs/endMs를 쓰는지 구분이 안 됐다.
 * 계단이면 앞쪽 구간만 자른 take는 전부 0, 뒤쪽 구간만 자른 take는 전부 255여야 해서 증명이 된다.
 * peaksError를 주면 피크 추출만 실패한다 (컷·probe는 정상).
 */
function fakeFfmpeg(durationMs: number, peaksError?: Error) {
  const cuts: Array<{ startMs: number; endMs: number }> = [];
  const peaksCalls: number[] = [];
  const ffmpeg: FfmpegRunner = {
    probeDurationMs: async () => durationMs,
    cut: async (_i, startMs, endMs) => { cuts.push({ startMs, endMs }); },
    peaks: async (_i, peaksPerSec) => {
      peaksCalls.push(peaksPerSec);
      if (peaksError) throw peaksError;
      const length = Math.ceil((durationMs / 1000) * peaksPerSec);
      const stepAt = 10 * 60 * peaksPerSec;
      return Uint8Array.from({ length }, (_, i) => (i < stepAt ? 0 : 255));
    },
  };
  return { ffmpeg, cuts, peaksCalls };
}

describe("SessionAnalysisService.run", () => {
  let tmp: string;
  beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), "bandapp-")); });
  afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

  it("ffprobe 길이를 초 단위로 올림해 예약하고, 성공하면 commit", async () => {
    const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
    const { storage } = fakeStorage();
    const { ffmpeg } = fakeFfmpeg(90 * MIN + 500);
    const { charges, calls } = fakeCharges();
    const gemini = { analyzeFile: async () => [] } as unknown as GeminiService;
    await new SessionAnalysisService(db, storage, gemini, ffmpeg, charges, tmp, 0).run("s");
    expect(calls.reserve).toEqual([{ sessionId: "s", bandId: "b", needSec: 90 * 60 + 1 }]);
    expect(calls.commit).toEqual(["s"]);
    expect(calls.refund).toEqual([]);
    expect(state.updates.at(-1)).toMatchObject({ status: "ready" });
  });

  it("시간이 부족하면 waiting_for_time으로 바꾸고 Gemini를 부르지 않는다", async () => {
    const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
    const { storage } = fakeStorage();
    const { ffmpeg, cuts } = fakeFfmpeg(60 * MIN);
    const { charges, calls } = fakeCharges({ ok: false, availableSec: 600 });
    let geminiCalls = 0;
    const gemini = { analyzeFile: async () => { geminiCalls += 1; return []; } } as unknown as GeminiService;
    await new SessionAnalysisService(db, storage, gemini, ffmpeg, charges, tmp, 0).run("s");
    expect(geminiCalls).toBe(0);
    expect(cuts).toEqual([]);
    expect(calls.commit).toEqual([]);
    expect(state.updates.at(-1)).toMatchObject({ status: "waiting_for_time", analysisError: null });
  });

  it("Gemini가 실패하면 refund하고 failed", async () => {
    const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
    const { storage } = fakeStorage();
    const { ffmpeg } = fakeFfmpeg(10 * MIN);
    const { charges, calls } = fakeCharges();
    const gemini = { analyzeFile: async () => { throw new Error("boom"); } } as unknown as GeminiService;
    await new SessionAnalysisService(db, storage, gemini, ffmpeg, charges, tmp, 0).run("s");
    expect(calls.refund).toEqual(["s"]);
    expect(calls.commit).toEqual([]);
    expect(state.updates.at(-1)).toMatchObject({ status: "failed" });
  });

  it("예약 자체가 실패(동시 중복 전달 등)하면 refund 없이 failed로 기록한다", async () => {
    const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
    const { storage } = fakeStorage();
    const { ffmpeg } = fakeFfmpeg(10 * MIN);
    const { charges, calls } = fakeCharges();
    (charges as unknown as { reserve: () => Promise<never> }).reserve = async () => { throw new Error("duplicate key"); };
    const gemini = { analyzeFile: async () => [] } as unknown as GeminiService;
    await new SessionAnalysisService(db, storage, gemini, ffmpeg, charges, tmp, 0).run("s");
    expect(calls.refund).toEqual([]);
    expect(state.updates.at(-1)).toMatchObject({ status: "failed" });
  });

  it("commit은 ready 트랜잭션 안에서 불린다", async () => {
    const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
    const { storage } = fakeStorage();
    const { ffmpeg } = fakeFfmpeg(10 * MIN);
    const { charges, calls } = fakeCharges();
    const gemini = { analyzeFile: async () => [] } as unknown as GeminiService;
    await new SessionAnalysisService(db, storage, gemini, ffmpeg, charges, tmp, 0).run("s");
    expect(calls.commitTx).toHaveLength(1);
    expect(calls.commitTx[0]).toBe(state.lastTx);
  });

  it("ready 트랜잭션이 실패하면(StaleSessionError 아님) refund 뒤 failed", async () => {
    const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" }, undefined, { failReadyTx: true });
    const { storage } = fakeStorage();
    const { ffmpeg } = fakeFfmpeg(10 * MIN);
    const { charges, calls } = fakeCharges();
    const gemini = { analyzeFile: async () => [] } as unknown as GeminiService;
    await new SessionAnalysisService(db, storage, gemini, ffmpeg, charges, tmp, 0).run("s");
    expect(calls.refund).toEqual(["s"]);
    expect(state.updates.at(-1)).toMatchObject({ status: "failed" });
  });

  it("refund가 실패해도 fail()은 실행된다", async () => {
    const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
    const { storage } = fakeStorage();
    const { ffmpeg } = fakeFfmpeg(10 * MIN);
    const { charges } = fakeCharges();
    (charges as unknown as { refund: () => Promise<never> }).refund = async () => { throw new Error("refund boom"); };
    const gemini = { analyzeFile: async () => { throw new Error("boom"); } } as unknown as GeminiService;
    await new SessionAnalysisService(db, storage, gemini, ffmpeg, charges, tmp, 0).run("s");
    expect(state.updates.at(-1)).toMatchObject({ status: "failed" });
  });

  it("downloads, chunks, analyzes, merges, cuts takes, uploads them, and marks the session ready", async () => {
    const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
    const { storage, calls } = fakeStorage();
    const { ffmpeg, cuts, peaksCalls } = fakeFfmpeg(45 * MIN);
    // 청크 0: 0..20:30, 청크 1: 19:30..40:30, 청크 2: 39:30..45:00
    const perChunk: TakeCandidate[][] = [
      [{ startMs: 1 * MIN, endMs: 5 * MIN, type: "PERFORMANCE", confidence: 0.9 }, { startMs: 19 * MIN, endMs: 20 * MIN + 30_000, type: "PERFORMANCE", confidence: 0.8 }],
      [{ startMs: 0, endMs: 2 * MIN, type: "PERFORMANCE", confidence: 0.85 }, { startMs: 10 * MIN, endMs: 10 * MIN + 10_000, type: "PARTIAL_PRACTICE", confidence: 0.5 }],
      [],
    ];
    const analyzeFile = vi.fn().mockImplementation(async () => perChunk.shift() ?? []);
    const gemini = { analyzeFile } as unknown as GeminiService;

    await new SessionAnalysisService(db, storage, gemini, ffmpeg, fakeCharges().charges, tmp, 0).run("s");

    expect(calls.downloads).toEqual(["bands/b/sessions/s/original.m4a"]);
    // DB 행이 있는 take(old.m4a)와, R2에만 남아있던 고아 객체(orphan.m4a, listKeys가 돌려줌) 둘 다 지운다.
    expect(calls.deleted).toEqual(["bands/b/sessions/s/takes/old.m4a", "bands/b/sessions/s/takes/orphan.m4a"]);
    expect(state.deletedTakes).toBe(1);
    expect(analyzeFile).toHaveBeenCalledTimes(3);
    // 청크 절단 3회 + take 절단 2회
    expect(cuts.slice(0, 3)).toEqual([
      { startMs: 0, endMs: 20 * MIN + 30_000 },
      { startMs: 20 * MIN - 30_000, endMs: 40 * MIN + 30_000 },
      { startMs: 40 * MIN - 30_000, endMs: 45 * MIN },
    ]);
    // 청크 1의 [0, 2분]은 오프셋 19:30을 더해 [19:30, 21:30]이 되고 청크 0의 [19:00, 20:30]과 겹쳐 하나로 합쳐진다.
    // 청크 1의 10초짜리 PARTIAL_PRACTICE는 최소 길이 미만이라 버려진다.
    expect(state.insertedTakes.map((t) => [t.index, t.name, t.startMs, t.endMs, t.type])).toEqual([
      [0, "Take 1", 1 * MIN - 5_000, 5 * MIN + 5_000, "PERFORMANCE"],
      [1, "Take 2", 19 * MIN - 5_000, 21 * MIN + 35_000, "PERFORMANCE"],
    ]);
    // 합친 뒤 앞뒤 5초씩 넓혀서 자른다
    expect(cuts.slice(3)).toEqual([
      { startMs: 1 * MIN - 5_000, endMs: 5 * MIN + 5_000 },
      { startMs: 19 * MIN - 5_000, endMs: 21 * MIN + 35_000 },
    ]);
    // 사이드카가 먼저(컷 루프 앞), 그 뒤 take 2개
    expect(calls.puts).toHaveLength(3);
    expect(calls.puts[0]).toBe("bands/b/sessions/s/peaks.bin");
    expect(calls.putTypes[0]).toBe("application/octet-stream");
    const sidecar = calls.putBodies.get("bands/b/sessions/s/peaks.bin")!;
    expect(sidecar.subarray(0, 4).toString("ascii")).toBe("TNPK");
    expect(sidecar.readUInt16LE(5)).toBe(50);
    expect(sidecar.length).toBe(8 + Math.ceil((45 * MIN) / 1000) * 50);
    expect(calls.puts[1]).toMatch(/^bands\/b\/sessions\/s\/takes\/.+\.m4a$/);
    expect(state.updates.at(-1)).toMatchObject({ status: "ready", takeCount: 2, durationMs: 45 * MIN, peaksKey: "bands/b/sessions/s/peaks.bin" });
    // take 행과 세션 update 모두 128버킷 피크를 싣는다 — 원본을 한 번만 디코드한다
    expect(peaksCalls).toEqual([50]);
    for (const t of state.insertedTakes) {
      const peaks = t.peaks as number[];
      expect(peaks).toHaveLength(128);
      expect(peaks.every((p) => Number.isInteger(p) && p >= 0 && p <= 255)).toBe(true);
    }
    // 계단(10분 지점에서 0→255)을 실제로 startMs/endMs로 슬라이스했는지 증명한다.
    // Take 1(1:00~5:00)은 10분 이전이라 전부 무음(0)이고, Take 2(19:00~21:30)는 10분 이후라 전부 255다.
    const [t0, t1] = state.insertedTakes as Array<{ peaks: number[] }>;
    expect(t0!.peaks).toEqual(Array.from({ length: 128 }, () => 0));
    expect(t1!.peaks.every((p) => p === 255)).toBe(true);
    const sessionPeaks = state.updates.at(-1)!.peaks as number[];
    expect(sessionPeaks).toHaveLength(128);
    expect(sessionPeaks[0]).toBe(0);
    expect(sessionPeaks[127]).toBe(255);
  });

  it("수동 take는 지우지 않고, Gemini 후보는 그 구간을 피해 잘리며, index는 그 뒤부터 매긴다 (2026-10-08)", async () => {
    const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
    const manualKey = "bands/b/sessions/s/takes/m1-v1.m4a";
    state.existingTakes = [
      { objectKey: "bands/b/sessions/s/takes/old.m4a", manual: false, index: 0, startMs: 0, endMs: 30_000 },
      { objectKey: manualKey, manual: true, index: 2, startMs: 4 * MIN, endMs: 6 * MIN },
    ];
    // listKeys는 수동 take의 객체도 돌려준다 — 고아로 오인해 지우면 안 된다
    const { storage, calls } = fakeStorage([manualKey, "bands/b/sessions/s/takes/orphan.m4a"]);
    // 15분이면 청크가 하나라 같은 후보가 두 번 잡히지 않는다
    const { ffmpeg, cuts } = fakeFfmpeg(15 * MIN);
    const analyzeFile = vi.fn().mockResolvedValue([
      { startMs: 1 * MIN, endMs: 5 * MIN, type: "PERFORMANCE", confidence: 0.9 },
      { startMs: 9 * MIN, endMs: 11 * MIN, type: "PERFORMANCE", confidence: 0.8 },
    ]);
    await new SessionAnalysisService(db, storage, { analyzeFile } as unknown as GeminiService, ffmpeg, fakeCharges().charges, tmp, 0).run("s");

    expect(calls.deleted).toEqual(["bands/b/sessions/s/takes/old.m4a", "bands/b/sessions/s/takes/orphan.m4a"]);
    expect(state.deletedTakes).toBe(1);
    // [0:55, 5:05]는 수동 take [4:00, 6:00]에 걸려 [0:55, 4:00]만 남는다
    expect(state.insertedTakes.map((t) => [t.index, t.name, t.startMs, t.endMs, t.manual])).toEqual([
      [3, "Take 4", 1 * MIN - 5_000, 4 * MIN, false],
      [4, "Take 5", 9 * MIN - 5_000, 11 * MIN + 5_000, false],
    ]);
    expect(cuts.slice(-2)).toEqual([
      { startMs: 1 * MIN - 5_000, endMs: 4 * MIN },
      { startMs: 9 * MIN - 5_000, endMs: 11 * MIN + 5_000 },
    ]);
    expect(state.updates.at(-1)).toMatchObject({ status: "ready", takeCount: 3 });
  });

  it("수동 take만 있는 세션은 delete(takes)를 부르지 않는다", async () => {
    const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
    state.existingTakes = [{ objectKey: "bands/b/sessions/s/takes/m1-v1.m4a", manual: true, index: 0, startMs: 0, endMs: 30_000 }];
    const { storage, calls } = fakeStorage([]);
    const { ffmpeg } = fakeFfmpeg(MIN);
    const analyzeFile = vi.fn().mockResolvedValue([]);
    await new SessionAnalysisService(db, storage, { analyzeFile } as unknown as GeminiService, ffmpeg, fakeCharges().charges, tmp, 0).run("s");
    expect(state.deletedTakes).toBe(0);
    expect(calls.deleted).toEqual([]);
    expect(state.updates.at(-1)).toMatchObject({ status: "ready", takeCount: 1 });
  });

  it("retries a chunk once and succeeds", async () => {
    const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
    const { storage } = fakeStorage();
    const { ffmpeg } = fakeFfmpeg(5 * MIN);
    const analyzeFile = vi.fn().mockRejectedValueOnce(new Error("503")).mockResolvedValueOnce([]);
    await new SessionAnalysisService(db, storage, { analyzeFile } as unknown as GeminiService, ffmpeg, fakeCharges().charges, tmp, 0).run("s");
    expect(analyzeFile).toHaveBeenCalledTimes(2);
    expect(state.updates.at(-1)).toMatchObject({ status: "ready", takeCount: 0 });
  });

  it("stores null peaks and still marks the session ready when peak extraction fails", async () => {
    const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
    const { storage, calls } = fakeStorage();
    const { ffmpeg } = fakeFfmpeg(5 * MIN, new Error("ffmpeg peaks failed"));
    const analyzeFile = vi.fn().mockResolvedValue([{ startMs: 0, endMs: 30_000, type: "PERFORMANCE", confidence: 0.9 }]);
    await new SessionAnalysisService(db, storage, { analyzeFile } as unknown as GeminiService, ffmpeg, fakeCharges().charges, tmp, 0).run("s");
    expect(state.insertedTakes).toHaveLength(1);
    expect(state.insertedTakes[0]!.peaks).toBeNull();
    expect(state.updates.at(-1)).toMatchObject({ status: "ready", takeCount: 1, peaks: null, peaksKey: null });
    expect(calls.puts.some((k) => k.endsWith("peaks.bin"))).toBe(false);
  });

  it("keeps 128-bucket peaks and ready but stores a null key when the sidecar upload fails", async () => {
    const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
    const { storage, calls } = fakeStorage(undefined, { failPutKeys: ["bands/b/sessions/s/peaks.bin"] });
    const { ffmpeg } = fakeFfmpeg(5 * MIN);
    const analyzeFile = vi.fn().mockResolvedValue([{ startMs: 0, endMs: 2 * MIN, type: "PERFORMANCE", confidence: 0.9 }]);
    await new SessionAnalysisService(db, storage, { analyzeFile } as unknown as GeminiService, ffmpeg, fakeCharges().charges, tmp, 0).run("s");
    expect(state.updates.at(-1)).toMatchObject({ status: "ready", takeCount: 1, peaksKey: null });
    expect(state.updates.at(-1)!.peaks as number[]).toHaveLength(128);
    expect(calls.puts).toHaveLength(1); // take 컷만
  });

  it("does not decode peaks when Gemini fails", async () => {
    const { db } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
    const { storage } = fakeStorage();
    const { ffmpeg, peaksCalls } = fakeFfmpeg(5 * MIN);
    const analyzeFile = vi.fn().mockRejectedValue(new Error("gemini down"));
    await new SessionAnalysisService(db, storage, { analyzeFile } as unknown as GeminiService, ffmpeg, fakeCharges().charges, tmp, 0).run("s");
    expect(peaksCalls).toEqual([]);
  });

  it("marks the session failed with the error when a chunk fails twice", async () => {
    const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
    const { storage } = fakeStorage();
    const { ffmpeg } = fakeFfmpeg(5 * MIN);
    const analyzeFile = vi.fn().mockRejectedValue(new Error("gemini down"));
    await new SessionAnalysisService(db, storage, { analyzeFile } as unknown as GeminiService, ffmpeg, fakeCharges().charges, tmp, 0).run("s");
    expect(analyzeFile).toHaveBeenCalledTimes(2);
    expect(state.updates.at(-1)).toMatchObject({ status: "failed", analysisError: expect.stringContaining("gemini down") });
  });

  it("ignores sessions that are not analyzing", async () => {
    const { db, state } = fakeDb({ id: "s", bandId: "b", status: "ready" });
    const { storage, calls } = fakeStorage();
    const analyzeFile = vi.fn();
    await new SessionAnalysisService(db, storage, { analyzeFile } as unknown as GeminiService, fakeFfmpeg(MIN).ffmpeg, fakeCharges().charges, tmp, 0).run("s");
    expect(calls.downloads).toEqual([]);
    expect(analyzeFile).not.toHaveBeenCalled();
    expect(state.updates).toEqual([]);
  });

  it("ignores unknown sessions", async () => {
    const { db } = fakeDb(undefined);
    const { storage, calls } = fakeStorage();
    await new SessionAnalysisService(db, storage, { analyzeFile: vi.fn() } as unknown as GeminiService, fakeFfmpeg(MIN).ffmpeg, fakeCharges().charges, tmp, 0).run("nope");
    expect(calls.downloads).toEqual([]);
  });

  it("also deletes take objects orphaned in R2 with no DB row (a previous run that died before its transaction committed)", async () => {
    const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
    state.existingTakes = []; // 이전 실행이 DB 행 없이 R2 객체만 남긴 상황
    const { storage, calls } = fakeStorage(["bands/b/sessions/s/takes/orphan.m4a"]);
    const { ffmpeg } = fakeFfmpeg(MIN);
    const analyzeFile = vi.fn().mockResolvedValue([]);
    await new SessionAnalysisService(db, storage, { analyzeFile } as unknown as GeminiService, ffmpeg, fakeCharges().charges, tmp, 0).run("s");
    expect(calls.listedPrefixes).toEqual(["bands/b/sessions/s/takes/"]);
    expect(calls.deleted).toEqual(["bands/b/sessions/s/takes/orphan.m4a"]);
    expect(state.deletedTakes).toBe(0); // DB 행이 없었으니 delete(takes)는 호출되지 않는다
  });

  it("does not clobber a session a duplicate delivery already resolved, and rolls back the take insert", async () => {
    const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" }, undefined, { staleOnReady: true });
    const { storage } = fakeStorage();
    const { ffmpeg } = fakeFfmpeg(5 * MIN);
    const analyzeFile = vi.fn().mockResolvedValue([{ startMs: 0, endMs: 30_000, type: "PERFORMANCE", confidence: 0.9 }]);
    const sc = fakeCharges();
    await new SessionAnalysisService(db, storage, { analyzeFile } as unknown as GeminiService, ffmpeg, sc.charges, tmp, 0).run("s");
    // 마무리 갱신이 analyzing 가드에 걸려 0행을 반환했으니 트랜잭션이 롤백되고, take는 커밋되지 않는다.
    expect(state.insertedTakes).toEqual([]);
    // "더 이상 내 세션이 아니다"라는 신호라 fail()로 덮어쓰지 않는다.
    expect(state.updates.some((u) => u.status === "failed")).toBe(false);
    expect(sc.calls.commit).toEqual([]);
    // 스위퍼가 failed로 돌린 경우 이 실행의 예약이 남을 수 있다 — 세션이 failed일 때만 돌려주는 환불을 부른다.
    expect(sc.calls.refund).toEqual(["s"]);
    expect(sc.calls.refundOpts).toEqual([{ onlyIfSessionFailed: true }]);
  });

  it("스위퍼가 실패 처리한 세션은 메시지가 도착하면 되살려 분석한다", async () => {
    const { db, state } = fakeDb({ id: "s", bandId: "b", status: "failed", analysisError: STALLED_ANALYSIS_MESSAGE });
    const { storage, calls } = fakeStorage();
    const analyzeFile = vi.fn().mockResolvedValue([]);
    await new SessionAnalysisService(db, storage, { analyzeFile } as unknown as GeminiService, fakeFfmpeg(MIN).ffmpeg, fakeCharges().charges, tmp, 0).run("s");
    expect(calls.downloads).toHaveLength(1);
    expect(state.updates.at(-1)).toMatchObject({ status: "ready" });
  });

  it("다른 이유로 failed인 세션은 되살리지 않는다", async () => {
    const { db, state } = fakeDb({ id: "s", bandId: "b", status: "failed", analysisError: "gemini down" });
    const { storage, calls } = fakeStorage();
    await new SessionAnalysisService(db, storage, { analyzeFile: vi.fn() } as unknown as GeminiService, fakeFfmpeg(MIN).ffmpeg, fakeCharges().charges, tmp, 0).run("s");
    expect(state.claims).toBe(1);
    expect(calls.downloads).toEqual([]);
    expect(state.updates).toEqual([]);
  });

  describe("session ready 알림 (2026-10-12)", () => {
    const gemini = { analyzeFile: async () => [] } as unknown as GeminiService;
    function hook(fail = false) {
      const calls: string[] = [];
      return { calls, hook: { onSessionReady: async (id: string) => { calls.push(id); if (fail) throw new Error("boom"); } } };
    }

    it("ready 커밋 뒤 onSessionReady를 한 번 부른다", async () => {
      const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
      const { storage } = fakeStorage();
      const { ffmpeg } = fakeFfmpeg(90 * MIN + 500);
      const { charges } = fakeCharges();
      const h = hook();
      await new SessionAnalysisService(db, storage, gemini, ffmpeg, charges, tmp, 0, h.hook).run("s");
      expect(state.updates.at(-1)).toMatchObject({ status: "ready" });
      expect(h.calls).toEqual(["s"]);
    });

    it("다른 워커가 먼저 끝냈으면(StaleSessionError) 부르지 않는다", async () => {
      const { db } = fakeDb({ id: "s", bandId: "b", status: "analyzing" }, undefined, { staleOnReady: true });
      const { storage } = fakeStorage();
      const { ffmpeg } = fakeFfmpeg(90 * MIN + 500);
      const { charges } = fakeCharges();
      const h = hook();
      await new SessionAnalysisService(db, storage, gemini, ffmpeg, charges, tmp, 0, h.hook).run("s");
      expect(h.calls).toEqual([]);
    });

    it("훅이 던져도 세션은 ready로 남고 failed로 바뀌지 않는다", async () => {
      const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
      const { storage } = fakeStorage();
      const { ffmpeg } = fakeFfmpeg(90 * MIN + 500);
      const { charges } = fakeCharges();
      const h = hook(true);
      await new SessionAnalysisService(db, storage, gemini, ffmpeg, charges, tmp, 0, h.hook).run("s");
      expect(state.updates.at(-1)).toMatchObject({ status: "ready" });
      expect(state.updates.some((u) => u.status === "failed")).toBe(false);
      expect(h.calls).toEqual(["s"]);
    });
  });
  describe("실행 기록 (2026-11-18 스펙)", () => {
    const USAGE = { inputTokens: 1000, audioInputTokens: 980, outputTokens: 50, thoughtsTokens: 200 };
    type OnUsage = (u: typeof USAGE) => void;

    it("ready: 청크마다 쓴 토큰을 더해 한 행으로 남긴다", async () => {
      const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
      const { ffmpeg } = fakeFfmpeg(30 * MIN);
      const gemini = { analyzeFile: async (_p: string, onUsage?: OnUsage) => { onUsage?.(USAGE); return []; } } as unknown as GeminiService;
      await new SessionAnalysisService(db, fakeStorage().storage, gemini, ffmpeg, fakeCharges().charges, tmp, 0).run("s");
      expect(state.runs).toHaveLength(1);
      expect(state.runs[0]).toMatchObject({
        sessionId: "s",
        model: "gemini-3.8-flash",
        outcome: "ready",
        audioMs: 30 * MIN,
        chunkCount: 2,
        geminiCalls: 2,
        inputTokens: 2000,
        audioInputTokens: 1960,
        outputTokens: 100,
        thoughtsTokens: 400,
      });
      expect(state.runs[0]!.wallMs).toEqual(expect.any(Number));
    });

    it("failed: 실패한 시도가 쓴 토큰도 남긴다", async () => {
      const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
      const { ffmpeg } = fakeFfmpeg(5 * MIN);
      // 응답은 왔지만(토큰은 쓰였지만) 파싱에 실패한 상황 — 두 번 시도하고 실패한다.
      const gemini = { analyzeFile: async (_p: string, onUsage?: OnUsage) => { onUsage?.(USAGE); throw new Error("bad json"); } } as unknown as GeminiService;
      await new SessionAnalysisService(db, fakeStorage().storage, gemini, ffmpeg, fakeCharges().charges, tmp, 0).run("s");
      expect(state.runs).toHaveLength(1);
      expect(state.runs[0]).toMatchObject({ outcome: "failed", chunkCount: 1, geminiCalls: 2, inputTokens: 2000 });
    });

    it("waiting_for_time: Gemini를 부르지 않은 실행도 남긴다", async () => {
      const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
      const gemini = { analyzeFile: async () => [] } as unknown as GeminiService;
      await new SessionAnalysisService(db, fakeStorage().storage, gemini, fakeFfmpeg(60 * MIN).ffmpeg, fakeCharges({ ok: false, availableSec: 0 }).charges, tmp, 0).run("s");
      expect(state.runs[0]).toMatchObject({ outcome: "waiting_for_time", audioMs: 60 * MIN, chunkCount: 0, geminiCalls: 0, inputTokens: 0 });
    });

    it("stale: 결과를 버린 실행도 쓴 토큰과 함께 남긴다", async () => {
      const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" }, undefined, { staleOnReady: true });
      const gemini = { analyzeFile: async (_p: string, onUsage?: OnUsage) => { onUsage?.(USAGE); return []; } } as unknown as GeminiService;
      await new SessionAnalysisService(db, fakeStorage().storage, gemini, fakeFfmpeg(5 * MIN).ffmpeg, fakeCharges().charges, tmp, 0).run("s");
      expect(state.runs[0]).toMatchObject({ outcome: "stale", geminiCalls: 1, inputTokens: 1000 });
    });

    it("집지 못한 세션은 남기지 않는다", async () => {
      const { db, state } = fakeDb({ id: "s", bandId: "b", status: "ready" });
      await new SessionAnalysisService(db, fakeStorage().storage, { analyzeFile: vi.fn() } as unknown as GeminiService, fakeFfmpeg(MIN).ffmpeg, fakeCharges().charges, tmp, 0).run("s");
      expect(state.runs).toEqual([]);
    });

    it("기록이 실패해도 세션은 ready다", async () => {
      const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" }, undefined, { failRunRecord: true });
      const gemini = { analyzeFile: async () => [] } as unknown as GeminiService;
      await new SessionAnalysisService(db, fakeStorage().storage, gemini, fakeFfmpeg(5 * MIN).ffmpeg, fakeCharges().charges, tmp, 0).run("s");
      expect(state.updates.at(-1)).toMatchObject({ status: "ready" });
      expect(state.updates.some((u) => u.status === "failed")).toBe(false);
    });
  });

  describe("진행 표시 (2026-11-17 스펙)", () => {
    // 30분 → 청크 2개. 청크마다 겹치지 않는 후보를 하나씩 돌려줘 take도 2개가 된다.
    const gemini = {
      analyzeFile: async () => [{ startMs: 1 * MIN, endMs: 5 * MIN, type: "PERFORMANCE", confidence: 0.9 }] as TakeCandidate[],
    } as unknown as GeminiService;

    it("청크와 take가 하나 끝날 때마다 updatedAt을 갱신한다", async () => {
      const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
      const { storage } = fakeStorage();
      const { ffmpeg } = fakeFfmpeg(30 * MIN);
      const { charges } = fakeCharges();
      await new SessionAnalysisService(db, storage, gemini, ffmpeg, charges, tmp, 0).run("s");
      const chunks = planChunks(30 * MIN).length;
      expect(chunks).toBe(2);
      expect(state.insertedTakes).toHaveLength(2);
      expect(state.updates.filter(isTouch)).toHaveLength(chunks + state.insertedTakes.length);
      expect(state.updates.at(-1)).toMatchObject({ status: "ready" });
    });

    it("진행 표시 갱신이 실패해도 분석은 ready로 끝난다", async () => {
      const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" }, undefined, { failTouch: true });
      const { storage } = fakeStorage();
      const { ffmpeg } = fakeFfmpeg(30 * MIN);
      const { charges, calls } = fakeCharges();
      await new SessionAnalysisService(db, storage, gemini, ffmpeg, charges, tmp, 0).run("s");
      expect(state.updates.at(-1)).toMatchObject({ status: "ready" });
      expect(state.updates.some((u) => u.status === "failed")).toBe(false);
      expect(calls.refund).toEqual([]);
      expect(state.insertedTakes).toHaveLength(2);
    });

    it("Gemini가 실패한 청크에서는 갱신하지 않는다", async () => {
      const { db, state } = fakeDb({ id: "s", bandId: "b", status: "analyzing" });
      const { storage } = fakeStorage();
      const { ffmpeg } = fakeFfmpeg(30 * MIN);
      const { charges } = fakeCharges();
      const failing = { analyzeFile: async () => { throw new Error("boom"); } } as unknown as GeminiService;
      await new SessionAnalysisService(db, storage, failing, ffmpeg, charges, tmp, 0).run("s");
      expect(state.updates.filter(isTouch)).toHaveLength(0);
      expect(state.updates.at(-1)).toMatchObject({ status: "failed" });
    });
  });
});
