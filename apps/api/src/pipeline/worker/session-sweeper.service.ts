import { Logger } from "@nestjs/common";
import type { Provider } from "@nestjs/common";
import { and, eq, lt } from "drizzle-orm";
import { BillingChargeService } from "../../modules/billing/billing-charge.service.js";
import { DB } from "../../infra/db/db.constants.js";
import type { Db } from "../../infra/db/db.module.js";
import { analysisCharges, sessions } from "../../infra/db/schema.js";
import { ANALYSIS_STALE_MS } from "../../modules/sessions/sessions.service.js";

export const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
export const STALLED_ANALYSIS_MESSAGE = "분석이 오래 멈춰 있어 중단했어요. 다시 시도해 주세요.";

/**
 * analyzing에 멈춘 세션을 failed로 돌린다 (2026-11-17 스펙).
 * 대상은 큐에 들어가지 못했거나(API가 발행 전에 죽음) DLQ까지 소진된 세션이다 — 워커가 한 번 죽은 경우는
 * SQS 재전달이 복구한다. 분석 서비스가 청크·take마다 updatedAt을 갱신하므로 기준은 "진전 없이 1시간"이다.
 */
export class SessionSweeperService {
  private readonly logger = new Logger(SessionSweeperService.name);
  private timer: NodeJS.Timeout | undefined;
  private sweeping = false;

  constructor(
    private readonly db: Db,
    private readonly charges: BillingChargeService,
  ) {}

  /** 실패 처리한 세션 id를 돌려준다. */
  async sweepOnce(now: Date = new Date()): Promise<string[]> {
    const cutoff = new Date(now.getTime() - ANALYSIS_STALE_MS);
    // 한 문장의 조건부 UPDATE — 워커가 먼저 ready로 커밋했다면 그 행은 여기 걸리지 않는다.
    // 반대로 여기서 먼저 바꾸면 워커의 마무리 트랜잭션이 analyzing 가드에 걸려 통째로 롤백된다.
    const stalled = await this.db
      .update(sessions)
      .set({ status: "failed", analysisError: STALLED_ANALYSIS_MESSAGE, updatedAt: now })
      .where(and(eq(sessions.status, "analyzing"), lt(sessions.updatedAt, cutoff)))
      .returning({ id: sessions.id });

    await this.refundFailedReservations();
    if (stalled.length > 0) this.logger.warn(`marked ${stalled.length} stalled session(s) failed: ${stalled.map((s) => s.id).join(", ")}`);
    return stalled.map((s) => s.id);
  }

  /**
   * failed인데 예약이 reserved로 남은 세션의 시간을 돌려준다. 방금 실패 처리한 세션뿐 아니라, 지난 회차나
   * 워커 실패 경로에서 환불이 실패해 남은 것도 여기서 다시 잡힌다 — 환불은 매 회차 재시도된다.
   */
  private async refundFailedReservations(): Promise<void> {
    const leftovers = await this.db
      .select({ id: analysisCharges.sessionId })
      .from(analysisCharges)
      .innerJoin(sessions, eq(sessions.id, analysisCharges.sessionId))
      .where(and(eq(analysisCharges.state, "reserved"), eq(sessions.status, "failed")));
    for (const { id } of leftovers) {
      await this.charges
        .refund(id, { onlyIfSessionFailed: true })
        .catch((err: unknown) => this.logger.error(`session ${id} refund failed: ${String(err)}`));
    }
  }

  /** 바로 한 번 돌고, 그 뒤 주기마다 돈다. */
  start(intervalMs: number = SWEEP_INTERVAL_MS): void {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), intervalMs);
    // 스위퍼 타이머만 남았다고 프로세스 종료가 막히면 안 된다.
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private tick(): void {
    // 앞 회차가 아직 돌고 있으면 건너뛴다 — DB가 느릴 때 스위프가 겹쳐 쌓이지 않게.
    if (this.sweeping) return;
    this.sweeping = true;
    this.sweepOnce()
      .catch((err: unknown) => this.logger.error(`sweep failed: ${String(err)}`))
      .finally(() => {
        this.sweeping = false;
      });
  }
}

export const sessionSweeperServiceProvider: Provider = {
  provide: SessionSweeperService,
  useFactory: (db: Db, charges: BillingChargeService) => new SessionSweeperService(db, charges),
  inject: [DB, BillingChargeService],
};
