import { BadRequestException, ConflictException, Logger, NotFoundException } from "@nestjs/common";
import type { Provider } from "@nestjs/common";
import { desc, eq } from "drizzle-orm";
import type {
  AudioUrl,
  CreateSessionInput,
  CreateSessionResult,
  Session,
  UploadPartUrl,
  UploadStatus,
  UploadedPart,
} from "@bandapp/types";
import { AnalysisProducer } from "../../pipeline/analysis/analysis.producer.js";
import { DB } from "../../infra/db/db.constants.js";
import type { Db } from "../../infra/db/db.module.js";
import { recordings, sessions } from "../../infra/db/schema.js";
import { MembershipsService } from "../memberships/memberships.service.js";
import { StorageService } from "../../infra/storage/storage.service.js";
import { sessionColumns, originalKey, titleFor, toSession, type SessionRow } from "./session-mapper.js";

export const PART_SIZE = 10 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;
export const PRESIGN_EXPIRES_SEC = 3600;
const MAX_PART_URLS_PER_REQUEST = 100;
// analyzing에 이 시간 이상 머문 세션은 retry를 허용한다. 두 가지 정체 경로를 다룬다:
// (1) API가 completeUpload 커밋 직후, 큐 발행 직전에 죽는 경우 — 세션은 analyzing인데 아무도 재시도하지 않는다.
// (2) 워커가 죽고 SQS 재전달이 DLQ까지 소진되는 경우 — 세션이 영원히 analyzing에 머문다.
// 워커가 청크·take 하나를 끝낼 때마다 updatedAt을 갱신하므로 이 값은 "진전 없이 1시간"을 뜻한다 —
// 분석 전체가 1시간을 넘겨도 진행 중이면 정체로 보지 않는다. 워커의 스위퍼(session-sweeper.service.ts)가
// 같은 값으로 멈춘 세션을 자동으로 failed로 돌린다 (2026-11-17 스펙).
export const ANALYSIS_STALE_MS = 60 * 60 * 1000;

export class SessionsService {
  private readonly logger = new Logger(SessionsService.name);

  constructor(
    private readonly db: Db,
    private readonly memberships: MembershipsService,
    private readonly storage: StorageService,
    private readonly producer: AnalysisProducer,
  ) {}

  async create(bandId: string, userId: string, input: CreateSessionInput): Promise<CreateSessionResult> {
    await this.memberships.assertMember(bandId, userId);
    const partCount = Math.ceil(input.sizeBytes / PART_SIZE);
    const [inserted] = await this.db
      .insert(sessions)
      .values({
        bandId,
        createdBy: userId,
        title: titleFor(input.startedAt),
        status: "uploading",
        startedAt: new Date(input.startedAt),
        durationMs: input.durationMs ?? null,
      })
      .returning({ id: sessions.id });
    if (!inserted) throw new Error("failed to insert session");
    // objectKey가 sessionId를 필요로 해서 세션 행을 먼저 만들었다 — R2 쪽 호출이 실패하면
    // recordings 없이 세션만 남아 이후 모든 조회가 404가 되고 retry도 닿지 못하니(uploading이라
    // failed가 아님) 방금 만든 세션 행을 지워 보정한다.
    const key = originalKey(bandId, inserted.id);
    let uploadId: string;
    try {
      ({ uploadId } = await this.storage.createMultipartUpload(key, input.contentType));
    } catch (err) {
      await this.db.delete(sessions).where(eq(sessions.id, inserted.id));
      throw err;
    }
    await this.db.insert(recordings).values({
      sessionId: inserted.id,
      objectKey: key,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      uploadId,
      partSize: PART_SIZE,
      partCount,
    });
    const session = await this.getRow(inserted.id, userId);
    return { session: toSession(session), upload: { partSize: PART_SIZE, partCount } };
  }

  async list(bandId: string, userId: string): Promise<Session[]> {
    await this.memberships.assertMember(bandId, userId);
    const rows = await this.db
      .select(sessionColumns(userId))
      .from(sessions)
      .where(eq(sessions.bandId, bandId))
      .orderBy(desc(sessions.startedAt));
    return rows.map(toSession);
  }

  async get(id: string, userId: string): Promise<Session> {
    return toSession(await this.loadForMember(id, userId));
  }

  /** 세션 스코프 엔드포인트의 공통 진입점 — 없으면 404, 밴드 멤버가 아니면 403. takes/comments도 쓴다. */
  async loadForMember(id: string, userId: string): Promise<SessionRow> {
    const row = await this.getRow(id, userId);
    await this.memberships.assertMember(row.bandId, userId);
    return row;
  }

  async partUrls(id: string, userId: string, partNumbers: number[]): Promise<UploadPartUrl[]> {
    const session = await this.loadForMember(id, userId);
    if (session.status !== "uploading") throw new ConflictException("이미 업로드가 끝난 세션이에요.");
    const rec = await this.recordingOf(id);
    if (partNumbers.length === 0 || partNumbers.length > MAX_PART_URLS_PER_REQUEST) {
      throw new BadRequestException(`partNumbers must contain 1-${MAX_PART_URLS_PER_REQUEST} entries`);
    }
    this.assertPartNumbers(partNumbers, rec.partCount);
    return Promise.all(
      partNumbers.map(async (partNumber) => ({
        partNumber,
        url: await this.storage.presignUploadPart(rec.objectKey, rec.uploadId, partNumber, PRESIGN_EXPIRES_SEC),
      })),
    );
  }

  async uploadStatus(id: string, userId: string): Promise<UploadStatus> {
    await this.loadForMember(id, userId);
    const rec = await this.recordingOf(id);
    const uploadedParts = rec.uploadStatus === "pending" ? await this.storage.listParts(rec.objectKey, rec.uploadId) : [];
    return { partSize: rec.partSize, partCount: rec.partCount, uploadedParts };
  }

  async completeUpload(id: string, userId: string, parts: UploadedPart[]): Promise<Session> {
    const session = await this.loadForMember(id, userId);
    if (session.status !== "uploading") throw new ConflictException("이미 업로드가 끝난 세션이에요.");
    const rec = await this.recordingOf(id);
    const numbers = new Set(parts.map((p) => p.partNumber));
    if (parts.length !== rec.partCount || numbers.size !== rec.partCount) {
      throw new BadRequestException(`parts must contain exactly ${rec.partCount} distinct entries`);
    }
    this.assertPartNumbers(parts.map((p) => p.partNumber), rec.partCount);
    await this.storage.completeMultipartUpload(rec.objectKey, rec.uploadId, parts);
    await this.db.transaction(async (tx) => {
      await tx
        .update(recordings)
        .set({ uploadStatus: "completed", completedAt: new Date() })
        .where(eq(recordings.id, rec.id));
      await tx.update(sessions).set({ status: "analyzing", updatedAt: new Date() }).where(eq(sessions.id, id));
    });
    await this.enqueue(id);
    return toSession(await this.getRow(id, userId));
  }

  async retry(id: string, userId: string): Promise<Session> {
    const session = await this.loadForMember(id, userId);
    const stale = session.status === "analyzing" && Date.now() - session.updatedAt.getTime() > ANALYSIS_STALE_MS;
    const retryable = session.status === "failed" || session.status === "waiting_for_time";
    if (!retryable && !stale) throw new ConflictException("실패했거나 시간을 기다리는 세션만 다시 시도할 수 있어요.");
    await this.db
      .update(sessions)
      .set({ status: "analyzing", analysisError: null, updatedAt: new Date() })
      .where(eq(sessions.id, id));
    await this.enqueue(id);
    return toSession(await this.getRow(id, userId));
  }

  async audioUrl(id: string, userId: string): Promise<AudioUrl> {
    const session = await this.loadForMember(id, userId);
    if (session.status === "uploading") throw new ConflictException("아직 업로드 중인 세션이에요.");
    const rec = await this.recordingOf(id);
    return {
      url: await this.storage.presignGet(rec.objectKey, PRESIGN_EXPIRES_SEC),
      expiresAt: new Date(Date.now() + PRESIGN_EXPIRES_SEC * 1000).toISOString(),
    };
  }

  /**
   * 고해상도 피크 사이드카의 presigned URL. 워커가 못 올렸거나 옛 세션이면 404 peaks_not_found —
   * 앱은 그때 128버킷(Session.peaks)으로 그린다 (2026-09-11 스펙 결정 5·14).
   */
  async peaksUrl(id: string, userId: string): Promise<AudioUrl> {
    const session = await this.loadForMember(id, userId);
    if (!session.peaksKey) throw new NotFoundException({ message: "파형 데이터가 아직 없어요.", code: "peaks_not_found" });
    return {
      url: await this.storage.presignGet(session.peaksKey, PRESIGN_EXPIRES_SEC),
      expiresAt: new Date(Date.now() + PRESIGN_EXPIRES_SEC * 1000).toISOString(),
    };
  }

  /** 큐 발행 실패는 사용자가 retry로 복구한다 — 세션을 failed로 남기고 삼킨다 (스펙 오류 처리 표). */
  private async enqueue(id: string): Promise<void> {
    try {
      await this.producer.enqueueAnalysis(id);
    } catch (err) {
      this.logger.error(`failed to enqueue analysis for session ${id}: ${String(err)}`);
      await this.db
        .update(sessions)
        .set({ status: "failed", analysisError: "분석 요청을 보내지 못했어요.", updatedAt: new Date() })
        .where(eq(sessions.id, id));
    }
  }

  private async getRow(id: string, userId: string): Promise<SessionRow> {
    const [row] = await this.db.select(sessionColumns(userId)).from(sessions).where(eq(sessions.id, id));
    if (!row) throw new NotFoundException("세션을 찾을 수 없어요.");
    return row;
  }

  /** partUrls/completeUpload가 공유하는 범위 검증 — 1..partCount를 벗어나면 400. */
  private assertPartNumbers(numbers: number[], partCount: number): void {
    for (const n of numbers) {
      if (!Number.isInteger(n) || n < 1 || n > partCount) {
        throw new BadRequestException(`partNumbers must be within 1..${partCount}`);
      }
    }
  }

  private async recordingOf(sessionId: string) {
    const rec = await this.db.query.recordings.findFirst({ where: eq(recordings.sessionId, sessionId) });
    if (!rec) throw new NotFoundException("녹음을 찾을 수 없어요.");
    // uploadId는 스키마상 nullable이지만 create()가 항상 채워 넣는다 — null이면 데이터가 깨진 것.
    if (rec.uploadId === null) throw new ConflictException("업로드 정보가 없는 세션이에요.");
    return rec as typeof rec & { uploadId: string };
  }
}

export const sessionsServiceProvider: Provider = {
  provide: SessionsService,
  useFactory: (db: Db, memberships: MembershipsService, storage: StorageService, producer: AnalysisProducer) =>
    new SessionsService(db, memberships, storage, producer),
  inject: [DB, MembershipsService, StorageService, AnalysisProducer],
};
