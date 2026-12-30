import { randomBytes } from "node:crypto";
import { GoneException, NotFoundException } from "@nestjs/common";
import type { Provider } from "@nestjs/common";
import { and, desc, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import type { BandInvite, InvitePreview, JoinInviteResult } from "@bandapp/types";
import { DB } from "../../infra/db/db.constants.js";
import type { Db } from "../../infra/db/db.module.js";
import { bandInvites, bandMembers, bands, users } from "../../infra/db/schema.js";
import { MembershipsService } from "../memberships/memberships.service.js";
import { inviteError } from "./invite-errors.js";

// MVP 정책 (기획서 11장): 링크 방식, 7일, MEMBER, owner 생성
const INVITE_TTL_DAYS = 7;
// 재사용 가능한 최소 잔여 수명 (스펙 결정 6). 이 밑으로는 재사용하지 않는다 —
// 합주실 보면대에 띄워둔 QR이 몇 분 뒤 죽어버리는 걸 막기 위함.
// INVITE_TTL_DAYS보다 충분히 작아야 한다 — 둘이 가까워지면 모든 발급이 하한에 걸려
// 재사용이 사실상 죽는다.
const REUSE_MIN_REMAINING_MS = 6 * 60 * 60 * 1000;

export class InvitesService {
  constructor(
    private readonly db: Db,
    private readonly memberships: MembershipsService,
  ) {}

  async create(bandId: string, userId: string): Promise<BandInvite> {
    await this.memberships.assertOwner(bandId, userId);
    // 화면 진입마다 새 링크가 생기지 않도록 살아있는 초대를 재사용한다 (스펙 결정 6).
    // 동시 요청이 둘 다 "없음"으로 판정해 2개가 생길 수 있으나, revoke가 활성 초대를
    // 전부 무효화하므로 보장이 깨지지 않는다. 밴드 단위 락은 얻는 것에 비해 비싸다.
    // findActive는 트랜잭션 밖에서 읽으므로, 이 읽기와 반환 사이에 removeMember의 revoke가
    // 커밋되면 이미 무효화된 URL을 돌려줄 수 있다 — 하지만 그 링크는 방금 내보낸 멤버가
    // 이미 쥐고 있던 것과 같아 새는 정보가 없고, owner는 화면을 다시 열면 그만이라 락·재시도·
    // 트랜잭션 없이 감수한다.
    const active = await this.findActive(bandId);
    if (active) return this.toBandInvite(active);
    const token = randomBytes(24).toString("base64url"); // 32자 — 충분히 긴 random token
    const expiresAt = new Date(Date.now() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000);
    const [row] = await this.db
      .insert(bandInvites)
      .values({ bandId, token, createdBy: userId, expiresAt })
      .returning();
    if (!row) throw new Error("failed to insert invite");
    return this.toBandInvite(row);
  }

  /**
   * "활성"의 정의는 findValid와 같되, 만료까지 REUSE_MIN_REMAINING_MS 이상 남아있어야 한다.
   * findActive가 findValid보다 느슨했다면 create가 preview/join에서는 이미 죽은 링크를
   * 돌려줄 수 있었다 — 그래서 두 판정은 원래 의도적으로 동일했다. 여기서는 반대로 더
   * 엄격하게 만든다: 잔여 수명이 6시간 미만인 초대는 재사용하지 않는다. 이건 안전하다 —
   * 재사용하지 않은 초대는 revoke되는 게 아니라 그냥 버려지고(방치), 곧 스스로
   * 만료되어 findValid 기준으로도 죽는다. 여럿이면 가장 최근 것.
   */
  private async findActive(bandId: string): Promise<typeof bandInvites.$inferSelect | null> {
    const [row] = await this.db
      .select()
      .from(bandInvites)
      .where(
        and(
          eq(bandInvites.bandId, bandId),
          isNull(bandInvites.revokedAt),
          gt(bandInvites.expiresAt, new Date(Date.now() + REUSE_MIN_REMAINING_MS)),
          or(isNull(bandInvites.maxUses), lt(bandInvites.usedCount, bandInvites.maxUses)),
        ),
      )
      .orderBy(desc(bandInvites.createdAt))
      .limit(1);
    return row ?? null;
  }

  private toBandInvite(row: typeof bandInvites.$inferSelect): BandInvite {
    return { id: row.id, url: this.inviteUrl(row.token), expiresAt: row.expiresAt.toISOString() };
  }

  /** 삭제된 밴드의 초대는 존재하지 않는 것으로 답한다 (2026-09-08 스펙 결정 4, 2026-09-02 결정 10). */
  private async liveBand(bandId: string): Promise<typeof bands.$inferSelect> {
    const band = await this.db.query.bands.findFirst({
      where: and(eq(bands.id, bandId), isNull(bands.deletedAt)),
    });
    if (!band) throw new NotFoundException(inviteError("invite_not_found"));
    return band;
  }

  async preview(token: string): Promise<InvitePreview> {
    const invite = await this.findValid(token);
    const band = await this.liveBand(invite.bandId);
    const creator = await this.db.query.users.findFirst({ where: eq(users.id, invite.createdBy) });
    const [count] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(bandMembers)
      .where(eq(bandMembers.bandId, invite.bandId));
    return {
      band: { name: band.name, memberCount: count?.n ?? 0 },
      invitedBy: { displayName: creator?.displayName ?? null },
      expiresAt: invite.expiresAt.toISOString(),
    };
  }

  /** idempotent — 이미 멤버면 오류 대신 alreadyMember=true (기획서 15장). */
  async join(token: string, userId: string): Promise<JoinInviteResult> {
    const invite = await this.findValid(token);
    await this.liveBand(invite.bandId);
    const existing = await this.db.query.bandMembers.findFirst({
      where: and(eq(bandMembers.bandId, invite.bandId), eq(bandMembers.userId, userId)),
    });
    if (existing) return { bandId: invite.bandId, alreadyMember: true };
    // findFirst 이후 실제 insert 사이에 동시 요청이 끼어들 수 있으므로
    // (band_id, user_id) PK 충돌을 onConflictDoNothing으로 흡수해 race-safe하게 만든다.
    const inserted = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(bandMembers)
        .values({ bandId: invite.bandId, userId, role: "member" })
        .onConflictDoNothing()
        .returning();
      if (!row) return false;
      await tx
        .update(bandInvites)
        .set({ usedCount: sql`${bandInvites.usedCount} + 1` })
        .where(eq(bandInvites.id, invite.id));
      return true;
    });
    return { bandId: invite.bandId, alreadyMember: !inserted };
  }

  async revoke(bandId: string, inviteId: string, userId: string): Promise<void> {
    await this.memberships.assertOwner(bandId, userId);
    const [row] = await this.db
      .update(bandInvites)
      .set({ revokedAt: new Date() })
      .where(and(eq(bandInvites.id, inviteId), eq(bandInvites.bandId, bandId)))
      .returning();
    if (!row) throw new NotFoundException("초대장을 찾을 수 없어요.");
  }

  private inviteUrl(token: string): string {
    const base = process.env.INVITE_LINK_BASE_URL;
    if (!base) throw new Error("INVITE_LINK_BASE_URL is not set");
    return `${base.replace(/\/+$/, "")}/invite/${token}`;
  }

  /**
   * 찾지 못한 토큰은 사유를 밝히지 않는다. 찾은 토큰은 이미 그 문자열을 쥔 사람에게만
   * 응답하는 것이라 사유를 알려도 새로 새는 정보가 없다 (스펙 결정 7).
   * 취소가 만료보다 먼저다 — 둘 다 해당해도 "취소됨"이 더 정확한 설명이다.
   */
  private async findValid(token: string): Promise<typeof bandInvites.$inferSelect> {
    const invite = await this.db.query.bandInvites.findFirst({
      where: eq(bandInvites.token, token),
    });
    if (!invite) throw new NotFoundException(inviteError("invite_not_found"));
    if (invite.revokedAt) throw new GoneException(inviteError("invite_revoked"));
    if (invite.expiresAt <= new Date()) throw new GoneException(inviteError("invite_expired"));
    if (invite.maxUses !== null && invite.usedCount >= invite.maxUses) {
      throw new GoneException(inviteError("invite_exhausted"));
    }
    return invite;
  }
}

export const invitesServiceProvider: Provider = {
  provide: InvitesService,
  useFactory: (db: Db, memberships: MembershipsService) => new InvitesService(db, memberships),
  inject: [DB, MembershipsService],
};
