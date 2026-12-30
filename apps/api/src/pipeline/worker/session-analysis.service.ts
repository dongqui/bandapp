import { randomUUID } from "node:crypto";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Logger } from "@nestjs/common";
import type { Provider } from "@nestjs/common";
import { and, eq, or } from "drizzle-orm";
import { defaultTakeName, PEAK_BUCKETS, type TakeCandidate } from "@bandapp/types";
import { carveAround, mergeCandidates, padCandidates, planChunks, type Chunk } from "../analysis/chunking.js";
import { DEFAULT_GEMINI_MODEL, GeminiService, type GeminiUsage } from "../analysis/gemini.service.js";
import { BillingChargeService } from "../../modules/billing/billing-charge.service.js";
import { DB } from "../../infra/db/db.constants.js";
import type { Db } from "../../infra/db/db.module.js";
import { analysisRuns, recordings, sessions, takes } from "../../infra/db/schema.js";
import { peaksKey, takeKey, takesPrefix } from "../../modules/sessions/session-mapper.js";
import { NotificationsService } from "../../modules/notifications/notifications.service.js";
import { StorageService } from "../../infra/storage/storage.service.js";
import { ExecFfmpegRunner, type FfmpegRunner } from "./ffmpeg.js";
import { PEAKS_PER_SEC, encodePeaksFile, slicePeaks } from "./peaks.js";
import { STALLED_ANALYSIS_MESSAGE } from "./session-sweeper.service.js";

const CHUNK_ATTEMPTS = 2;
const TAKE_CONTENT_TYPE = "audio/mp4";
const PEAKS_CONTENT_TYPE = "application/octet-stream";

/**
 * 중복 전달 경합 방지용 마커 (다른 워커가 이미 이 세션을 처리해 status가 더 이상 analyzing이 아닌 경우).
 * DB 오류가 아니라 "더 이상 내 세션이 아니다"라는 신호라 fail()을 호출하지 않고 조용히 넘어간다.
 */
class StaleSessionError extends Error {
  constructor(sessionId: string) {
    super(`session ${sessionId} is no longer analyzing (handled by another delivery), skipping ready update`);
    this.name = "StaleSessionError";
  }
}

/** ready 커밋 뒤 호출되는 훅 — NotificationsService가 구조적으로 만족한다. 워커 테스트는 기록기를 꽂는다 */
export interface SessionReadyHook {
  onSessionReady(sessionId: string): Promise<void>;
}
const NOOP_READY_HOOK: SessionReadyHook = { onSessionReady: async () => undefined };

/** 분석이 남겨 두는 수동 take의 위치 */
interface ManualTake {
  index: number;
  startMs: number;
  endMs: number;
}

interface RunStats {
  outcome: "ready" | "failed" | "waiting_for_time" | "stale";
  audioMs: number | null;
  chunkCount: number;
  geminiCalls: number;
  inputTokens: number;
  audioInputTokens: number;
  outputTokens: number;
  thoughtsTokens: number;
}

export class SessionAnalysisService {
  private readonly logger = new Logger(SessionAnalysisService.name);

  constructor(
    private readonly db: Db,
    private readonly storage: StorageService,
    private readonly gemini: GeminiService,
    private readonly ffmpeg: FfmpegRunner,
    private readonly charges: BillingChargeService,
    private readonly tmpRoot: string = tmpdir(),
    private readonly retryDelayMs: number = 2000,
    private readonly readyHook: SessionReadyHook = NOOP_READY_HOOK,
  ) {}

  /**
   * 파이프라인 오류는 세션을 failed로 기록하고 삼킨다 — consumer가 메시지를 지운다 (스펙 결정 7).
   * DB 읽기 자체가 실패하면 throw해서 메시지를 남긴다 (재전달로 복구될 수 있는 오류).
   */
  async run(sessionId: string): Promise<void> {
    // 실행 도중 배포로 환경변수가 바뀌어도 이 세션은 시작할 때의 모델로 끝까지 간다 —
    // 마무리 트랜잭션이 기록하는 값과 실제로 호출한 모델이 어긋나지 않도록 한 번만 읽어 둔다.
    const model = process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL;
    // 읽고 나서 판단하지 않고 조건부 UPDATE로 "집는다" — 받은 순간 updatedAt이 새로워져, 큐에서 오래 기다린
    // 세션을 다운로드 도중에 스위퍼가 멈춘 것으로 오판하지 못한다 (2026-11-17 스펙).
    // 스위퍼가 이미 실패 처리한 세션도 되살린다: 메시지가 도착했다는 것 자체가 멈춘 게 아니라
    // 큐에서 기다리고 있었다는 증거다 (워커가 오래 내려가 있었거나 큐가 밀린 경우).
    const [session] = await this.db
      .update(sessions)
      .set({ status: "analyzing", analysisError: null, updatedAt: new Date() })
      .where(
        and(
          eq(sessions.id, sessionId),
          or(eq(sessions.status, "analyzing"), and(eq(sessions.status, "failed"), eq(sessions.analysisError, STALLED_ANALYSIS_MESSAGE))),
        ),
      )
      .returning({ bandId: sessions.bandId });
    if (!session) {
      this.logger.warn(`session ${sessionId} not found or not awaiting analysis, ignoring`);
      return;
    }
    const recording = await this.db.query.recordings.findFirst({ where: eq(recordings.sessionId, sessionId) });
    if (!recording) {
      await this.fail(sessionId, "녹음 파일 정보가 없어요.");
      return;
    }

    const startedAt = Date.now();
    const stats: RunStats = { outcome: "failed", audioMs: null, chunkCount: 0, geminiCalls: 0, inputTokens: 0, audioInputTokens: 0, outputTokens: 0, thoughtsTokens: 0 };
    const onUsage = (u: GeminiUsage) => {
      stats.geminiCalls += 1;
      stats.inputTokens += u.inputTokens;
      stats.audioInputTokens += u.audioInputTokens;
      stats.outputTokens += u.outputTokens;
      stats.thoughtsTokens += u.thoughtsTokens;
    };

    const workDir = await mkdtemp(join(this.tmpRoot, `session-${sessionId}-`));
    // 이 실행이 직접 예약했을 때만 실패 시 환불한다 — 예약 자체가 throw했다면 환불할 게 없다.
    let reservedForRefund = false;
    try {
      const manualTakes = await this.resetTakes(session.bandId, sessionId);

      const original = join(workDir, "original.m4a");
      await this.storage.downloadToFile(recording.objectKey, original);
      const durationMs = await this.ffmpeg.probeDurationMs(original);
      stats.audioMs = durationMs;
      await this.db
        .update(sessions)
        .set({ durationMs, updatedAt: new Date() })
        .where(and(eq(sessions.id, sessionId), eq(sessions.status, "analyzing")));

      // 결제 게이트 (2026-10-03 스펙): 길이를 확정한 뒤, Gemini를 부르기 전에 시간을 예약한다.
      // 부족하면 waiting_for_time — 녹음·재생은 되고 분석만 기다린다. 시간을 산 뒤 /retry가 다시 큐에 넣는다.
      const needSec = Math.ceil(durationMs / 1000);
      const reserved = await this.charges.reserve(sessionId, session.bandId, needSec);
      if (!reserved.ok) {
        await this.db
          .update(sessions)
          .set({ status: "waiting_for_time", analysisError: null, updatedAt: new Date() })
          .where(and(eq(sessions.id, sessionId), eq(sessions.status, "analyzing")));
        this.logger.log(`session ${sessionId}: waiting for time (need ${needSec}s, available ${reserved.availableSec}s)`);
        stats.outcome = "waiting_for_time";
        return;
      }
      reservedForRefund = true;

      const chunks = planChunks(durationMs);
      stats.chunkCount = chunks.length;
      const candidates: TakeCandidate[] = [];
      for (const chunk of chunks) {
        candidates.push(...(await this.analyzeChunk(original, chunk, workDir, onUsage)));
        await this.touch(sessionId);
      }
      // 경계는 앞뒤 5초 여유를 둔다 — 카운트인과 마지막 울림까지 take에 담기게 (2026-10-02)
      // 수동 take 구간은 Gemini 후보에서 도려낸다 — 사용자가 직접 만든 take가 분석 결과와 겹치지 않게 (2026-10-08)
      const merged = carveAround(padCandidates(mergeCandidates(candidates), durationMs), manualTakes);
      // index는 남아 있는 수동 take 뒤부터 — (session_id, index) unique
      const indexBase = manualTakes.reduce((m, t) => Math.max(m, t.index + 1), 0);
      // Gemini가 끝난 뒤에 디코드한다 — 분석이 실패하면 디코드 비용을 쓰지 않는다 (스펙 결정 7)
      const hires = await this.extractPeaks(sessionId, original);
      // 사이드카는 take 컷보다 먼저 올린다 — 컷이 실패해도 파형은 남는다. 실패해도 세션은 ready (2026-09-11 스펙 결정 5)
      const sidecarKey = hires ? await this.uploadPeaks(session.bandId, sessionId, hires, workDir) : null;

      const rows: (typeof takes.$inferInsert)[] = [];
      for (const [i, candidate] of merged.entries()) {
        const index = indexBase + i;
        const takeId = randomUUID();
        const key = takeKey(session.bandId, sessionId, takeId);
        const output = join(workDir, `take-${index}.m4a`);
        await this.ffmpeg.cut(original, candidate.startMs, candidate.endMs, output);
        await this.storage.putFile(key, output, TAKE_CONTENT_TYPE);
        // R2 업로드가 끝났으니 로컬 사본은 바로 지운다 — take 여러 개가 쌓이는 동안 임시 디스크가
        // 꽉 차는 걸 막는다. 스펙 테스트의 가짜 ffmpeg는 파일을 실제로 만들지 않으니 ENOENT는 무시한다.
        await unlink(output).catch(() => undefined);
        await this.touch(sessionId);
        rows.push({
          id: takeId,
          sessionId,
          index,
          name: defaultTakeName(index),
          startMs: candidate.startMs,
          endMs: candidate.endMs,
          type: candidate.type,
          confidence: candidate.confidence,
          objectKey: key,
          peaks: hires ? slicePeaks(hires, PEAKS_PER_SEC, candidate.startMs, candidate.endMs, PEAK_BUCKETS) : null,
          manual: false,
        });
      }

      await this.db.transaction(async (tx) => {
        if (rows.length > 0) await tx.insert(takes).values(rows);
        // 중복 전달 경합 방지: 이 실행이 시작됐을 때와 같은 analyzing 상태일 때만 ready로 바꾼다.
        // 다른 워커가 먼저 끝냈다면(status가 이미 바뀌었다면) 0행이 반환되고, 그걸 throw로 알려
        // 위 insert까지 통째로 롤백시킨다.
        const updated = await tx
          .update(sessions)
          .set({
            status: "ready",
            takeCount: manualTakes.length + rows.length,
            durationMs,
            analysisError: null,
            analysisModel: model,
            peaks: hires ? slicePeaks(hires, PEAKS_PER_SEC, 0, durationMs, PEAK_BUCKETS) : null,
            peaksKey: sidecarKey,
            updatedAt: new Date(),
          })
          .where(and(eq(sessions.id, sessionId), eq(sessions.status, "analyzing")))
          .returning({ id: sessions.id });
        if (updated.length === 0) throw new StaleSessionError(sessionId);
        // ready와 charged를 한 트랜잭션에 묶는다 — 밖에서 commit이 실패하면 ready 세션을 환불하거나 예약이 영원히 남는다.
        await this.charges.commit(sessionId, tx);
      });
      stats.outcome = "ready";
      // 알림은 커밋 뒤, 보조 작업 — 실패해도 세션은 ready다 (2026-10-12 스펙 결정 5)
      await this.readyHook.onSessionReady(sessionId).catch((err) => this.logger.warn(`session ${sessionId}: ready notification failed: ${String(err)}`));
      this.logger.log(`session ${sessionId}: ${rows.length} takes from ${chunks.length} chunks, peaks ${hires ? hires.length : "none"}, sidecar ${sidecarKey ? "uploaded" : "none"}`);
    } catch (err) {
      if (err instanceof StaleSessionError) {
        this.logger.warn(err.message);
        stats.outcome = "stale";
        // 다른 전달이 ready로 끝냈다면 예약은 이미 charged라 아무 일도 없다. 스위퍼가 failed로 돌린 뒤라면
        // 이 실행이 건 예약이 남아 있을 수 있어 돌려준다 — 세션이 failed일 때만 (retry로 다시 도는 중이면 건드리지 않는다).
        if (reservedForRefund) {
          await this.charges
            .refund(sessionId, { onlyIfSessionFailed: true })
            .catch((e) => this.logger.error(`session ${sessionId} refund failed: ${String(e)}`));
        }
      } else {
        this.logger.error(`session ${sessionId} analysis failed: ${String(err)}`);
        if (reservedForRefund) await this.charges.refund(sessionId).catch((e) => this.logger.error(`session ${sessionId} refund failed: ${String(e)}`));
        await this.fail(sessionId, err instanceof Error ? err.message : String(err));
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
      await this.recordRun(sessionId, model, stats, Date.now() - startedAt);
    }
  }

  /**
   * 원가 측정용 실행 기록 (2026-11-18 스펙). 실패한 실행도 그때까지 쓴 토큰과 함께 남긴다 —
   * 실패·재시도도 비용이다. 기록일 뿐이라 실패해도 분석 결과에는 영향을 주지 않는다.
   */
  private async recordRun(sessionId: string, model: string, stats: RunStats, wallMs: number): Promise<void> {
    try {
      await this.db.insert(analysisRuns).values({ sessionId, model, ...stats, wallMs });
    } catch (err) {
      this.logger.warn(`session ${sessionId}: failed to record analysis run: ${String(err)}`);
    }
  }

  /**
   * 재시도 멱등성 (스펙 결정 9): 이전 실행이 남긴 take 행과 R2 객체를 지운다.
   * 이전 실행이 트랜잭션 커밋 전에 죽었다면 take 객체가 R2에는 올라갔는데 DB 행은 없는 상태로
   * 남을 수 있다 — DB 행뿐 아니라 take 접두어 전체를 나열해 고아 객체까지 함께 지운다.
   * 수동 take(2026-10-08)는 행도 객체도 남기고 돌려준다 — 후보 도려내기와 index 배정에 쓴다.
   */
  private async resetTakes(bandId: string, sessionId: string): Promise<ManualTake[]> {
    const existing = await this.db.query.takes.findMany({ where: eq(takes.sessionId, sessionId) });
    const manual = existing.filter((t) => t.manual);
    const generated = existing.filter((t) => !t.manual);
    const keep = new Set(manual.map((t) => t.objectKey));
    const orphanKeys = await this.storage.listKeys(takesPrefix(bandId, sessionId));
    const keys = [...new Set([...generated.map((t) => t.objectKey), ...orphanKeys])].filter((k) => !keep.has(k));
    if (keys.length > 0) await this.storage.deleteObjects(keys);
    if (generated.length > 0) await this.db.delete(takes).where(and(eq(takes.sessionId, sessionId), eq(takes.manual, false)));
    return manual.map((t) => ({ index: t.index, startMs: t.startMs, endMs: t.endMs }));
  }

  private async analyzeChunk(original: string, chunk: Chunk, workDir: string, onUsage: (u: GeminiUsage) => void): Promise<TakeCandidate[]> {
    const path = join(workDir, `chunk-${chunk.index}.m4a`);
    await this.ffmpeg.cut(original, chunk.startMs, chunk.endMs, path);
    try {
      let lastError: unknown;
      for (let attempt = 1; attempt <= CHUNK_ATTEMPTS; attempt++) {
        try {
          const found = await this.gemini.analyzeFile(path, onUsage);
          return found.map((c) => ({ ...c, startMs: c.startMs + chunk.startMs, endMs: c.endMs + chunk.startMs }));
        } catch (err) {
          lastError = err;
          this.logger.warn(`chunk ${chunk.index} attempt ${attempt} failed: ${String(err)}`);
          // 재시도 사이에 잠깐 쉰다 — Gemini가 일시적으로 과부하일 때 바로 재요청하면 같은 오류가
          // 반복될 뿐이다. 스펙 테스트는 retryDelayMs=0으로 넘겨 이 대기를 건너뛴다.
          if (attempt < CHUNK_ATTEMPTS) await new Promise((r) => setTimeout(r, this.retryDelayMs));
        }
      }
      throw lastError instanceof Error ? lastError : new Error(String(lastError));
    } finally {
      // 청크 분석이 끝나면(성공하든 실패하든) 로컬 사본은 바로 지운다 — 임시 디스크 압박을 줄인다.
      // 스펙의 가짜 ffmpeg는 파일을 실제로 만들지 않으니 ENOENT는 무시한다.
      await unlink(path).catch(() => undefined);
    }
  }

  /**
   * 파형은 재생 화면의 장식이지 분석 결과가 아니다 — 피크 추출이 실패해도 세션은 ready가 되고
   * peaks만 null로 남긴다 (스펙 결정 5). 앱은 null을 평평한 플레이스홀더로 그린다.
   */
  private async extractPeaks(sessionId: string, original: string): Promise<Uint8Array | null> {
    try {
      return await this.ffmpeg.peaks(original, PEAKS_PER_SEC);
    } catch (err) {
      this.logger.warn(`session ${sessionId}: peaks failed, storing null: ${String(err)}`);
      return null;
    }
  }

  /**
   * 고해상도 피크를 peaks.bin으로 R2에 올리고 키를 돌려준다. 쓰기·업로드가 실패하면 warn 로그 + null —
   * 앱은 128버킷 폴백으로 그린다 (2026-09-11 스펙 결정 5). retry는 같은 키를 덮어쓴다.
   */
  private async uploadPeaks(bandId: string, sessionId: string, hires: Uint8Array, workDir: string): Promise<string | null> {
    const key = peaksKey(bandId, sessionId);
    const path = join(workDir, "peaks.bin");
    try {
      await writeFile(path, encodePeaksFile(hires, PEAKS_PER_SEC));
      await this.storage.putFile(key, path, PEAKS_CONTENT_TYPE);
      return key;
    } catch (err) {
      this.logger.warn(`session ${sessionId}: peaks sidecar upload failed, storing null key: ${String(err)}`);
      return null;
    } finally {
      await unlink(path).catch(() => undefined);
    }
  }

  /**
   * 진행 표시 (2026-11-17 스펙): 청크·take 하나가 끝날 때마다 updatedAt을 갱신한다. 스위퍼와 수동 retry가
   * "진전 없이 ANALYSIS_STALE_MS"를 멈춘 분석으로 보므로, 이게 없으면 오래 걸리는 정상 분석이 오판된다.
   * 표시일 뿐이라 실패해도 분석은 계속한다. analyzing이 아니면(스위퍼나 다른 전달이 이미 처리) 건드리지 않는다.
   */
  private async touch(sessionId: string): Promise<void> {
    try {
      await this.db
        .update(sessions)
        .set({ updatedAt: new Date() })
        .where(and(eq(sessions.id, sessionId), eq(sessions.status, "analyzing")));
    } catch (err) {
      this.logger.warn(`session ${sessionId}: progress touch failed: ${String(err)}`);
    }
  }

  private async fail(sessionId: string, message: string): Promise<void> {
    // 다른 워커가 이미 이 세션을 끝냈다면(status가 더 이상 analyzing이 아니면) 덮어쓰지 않는다 — 중복 전달 경합 방지.
    await this.db
      .update(sessions)
      .set({ status: "failed", analysisError: message.slice(0, 500), updatedAt: new Date() })
      .where(and(eq(sessions.id, sessionId), eq(sessions.status, "analyzing")));
  }
}

export const sessionAnalysisServiceProvider: Provider = {
  provide: SessionAnalysisService,
  useFactory: (db: Db, storage: StorageService, gemini: GeminiService, charges: BillingChargeService, notifications: NotificationsService) =>
    new SessionAnalysisService(db, storage, gemini, new ExecFfmpegRunner(), charges, tmpdir(), 2000, notifications),
  inject: [DB, StorageService, GeminiService, BillingChargeService, NotificationsService],
};
