import type { INestApplication } from "@nestjs/common";
import { and, eq, sql } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bandInvites, bandMembers, bands } from "../src/infra/db/schema.js";
import { DB } from "../src/infra/db/db.constants.js";
import type { Db } from "../src/infra/db/db.module.js";
import { createTestApp, loginAs, providerUser } from "./app-util.js";
import { createTestDb, truncateAll } from "./db-util.js";

describe("bands API", () => {
  const db = createTestDb();
  let app: INestApplication;
  let owner: { accessToken: string; userId: string };

  beforeEach(async () => {
    await truncateAll(db);
    app = await createTestApp({ google: providerUser("owner-1") });
    owner = await loginAs(app);
  });
  afterEach(() => app.close());

  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  async function createBand(token: string, name = "FRIDAY NIGHT"): Promise<string> {
    const res = await request(app.getHttpServer()).post("/bands").set(auth(token)).send({ name }).expect(201);
    return res.body.id;
  }

  async function secondUser(subject = "member-1"): Promise<{ accessToken: string; userId: string }> {
    const other = await createTestApp({ google: providerUser(subject, "Minsoo") });
    const login = await loginAs(other);
    await other.close();
    return login;
  }

  it("밴드를 만들면 만든 사람이 owner다", async () => {
    const res = await request(app.getHttpServer())
      .post("/bands")
      .set(auth(owner.accessToken))
      .send({ name: "FRIDAY NIGHT" })
      .expect(201);
    expect(res.body).toMatchObject({ name: "FRIDAY NIGHT", memberCount: 1 });
    const members = await request(app.getHttpServer())
      .get(`/bands/${res.body.id}/members`)
      .set(auth(owner.accessToken))
      .expect(200);
    expect(members.body).toEqual([
      { id: owner.userId, name: "Dongjin", role: "owner", part: null },
    ]);
  });

  it("멤버 목록은 파트를 함께 준다", async () => {
    const bandId = await createBand(owner.accessToken);
    await db
      .update(bandMembers)
      .set({ part: "guitar" })
      .where(and(eq(bandMembers.bandId, bandId), eq(bandMembers.userId, owner.userId)));
    const res = await request(app.getHttpServer())
      .get(`/bands/${bandId}/members`)
      .set(auth(owner.accessToken))
      .expect(200);
    expect(res.body[0]).toMatchObject({ role: "owner", part: "guitar" });
  });

  it("GET /bands는 내가 속한 밴드만 memberCount와 함께 준다", async () => {
    const bandId = await createBand(owner.accessToken);
    const stranger = await secondUser("stranger-1");
    await db.insert(bandMembers).values({ bandId, userId: stranger.userId, role: "member" });
    const mine = await request(app.getHttpServer()).get("/bands").set(auth(owner.accessToken)).expect(200);
    expect(mine.body).toHaveLength(1);
    expect(mine.body[0]).toMatchObject({ id: bandId, memberCount: 2 });
    const theirs = await request(app.getHttpServer()).get("/bands").set(auth(stranger.accessToken)).expect(200);
    expect(theirs.body).toHaveLength(1);
  });

  it("비멤버는 멤버 목록에 403 — 서버가 항상 검증한다 (기획서 9장)", async () => {
    const bandId = await createBand(owner.accessToken);
    const stranger = await secondUser("stranger-2");
    await request(app.getHttpServer())
      .get(`/bands/${bandId}/members`)
      .set(auth(stranger.accessToken))
      .expect(403);
  });

  it("member는 탈퇴할 수 있다", async () => {
    const bandId = await createBand(owner.accessToken);
    const member = await secondUser();
    await db.insert(bandMembers).values({ bandId, userId: member.userId, role: "member" });
    await request(app.getHttpServer())
      .delete(`/bands/${bandId}/members/me`)
      .set(auth(member.accessToken))
      .expect(204);
    const members = await request(app.getHttpServer())
      .get(`/bands/${bandId}/members`)
      .set(auth(owner.accessToken))
      .expect(200);
    expect(members.body).toHaveLength(1);
  });

  it("다른 멤버가 있는 밴드의 owner 탈퇴는 409", async () => {
    const bandId = await createBand(owner.accessToken);
    const member = await secondUser();
    await db.insert(bandMembers).values({ bandId, userId: member.userId, role: "member" });
    const res = await request(app.getHttpServer())
      .delete(`/bands/${bandId}/members/me`)
      .set(auth(owner.accessToken))
      .expect(409);
    expect(res.body.code).toBe("band_owner_must_transfer");
  });

  it("혼자 남은 owner가 탈퇴하면 밴드가 삭제된다", async () => {
    const bandId = await createBand(owner.accessToken);
    await request(app.getHttpServer())
      .delete(`/bands/${bandId}/members/me`)
      .set(auth(owner.accessToken))
      .expect(204);
    const mine = await request(app.getHttpServer()).get("/bands").set(auth(owner.accessToken)).expect(200);
    expect(mine.body).toHaveLength(0);
    const row = await db.query.bands.findFirst({ where: eq(bands.id, bandId) });
    expect(row).toBeDefined();
    expect(row?.deletedAt).not.toBeNull();
  });

  it("owner는 팀원을 내보내고, 그 밴드의 활성 초대가 함께 무효화된다", async () => {
    const bandId = await createBand(owner.accessToken);
    const member = await secondUser("kick-target");
    await db.insert(bandMembers).values({ bandId, userId: member.userId, role: "member" });
    const invite = await request(app.getHttpServer())
      .post(`/bands/${bandId}/invites`)
      .set(auth(owner.accessToken))
      .expect(201);

    await request(app.getHttpServer())
      .delete(`/bands/${bandId}/members/${member.userId}`)
      .set(auth(owner.accessToken))
      .expect(204);

    const members = await request(app.getHttpServer())
      .get(`/bands/${bandId}/members`)
      .set(auth(owner.accessToken))
      .expect(200);
    expect(members.body).toHaveLength(1);

    const rows = await db.query.bandInvites.findMany({ where: eq(bandInvites.bandId, bandId) });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(invite.body.id);
    expect(rows[0]!.revokedAt).not.toBeNull();
  });

  it("다른 밴드의 초대는 내보내기에 영향받지 않는다", async () => {
    const bandA = await createBand(owner.accessToken, "BAND A");
    const bandB = await createBand(owner.accessToken, "BAND B");
    const member = await secondUser("kick-target-2");
    await db.insert(bandMembers).values({ bandId: bandA, userId: member.userId, role: "member" });
    const inviteB = await request(app.getHttpServer())
      .post(`/bands/${bandB}/invites`)
      .set(auth(owner.accessToken))
      .expect(201);

    await request(app.getHttpServer())
      .delete(`/bands/${bandA}/members/${member.userId}`)
      .set(auth(owner.accessToken))
      .expect(204);

    const rows = await db.query.bandInvites.findMany({ where: eq(bandInvites.bandId, bandB) });
    expect(rows[0]!.revokedAt).toBeNull();
    expect(inviteB.body.id).toBe(rows[0]!.id);
  });

  it("내보내기 권한과 대상 검증", async () => {
    const bandId = await createBand(owner.accessToken);
    const member = await secondUser("plain-member");
    await db.insert(bandMembers).values({ bandId, userId: member.userId, role: "member" });
    const other = await secondUser("another-member");
    await db.insert(bandMembers).values({ bandId, userId: other.userId, role: "member" });

    // member는 다른 member를 내보낼 수 없다
    await request(app.getHttpServer())
      .delete(`/bands/${bandId}/members/${other.userId}`)
      .set(auth(member.accessToken))
      .expect(403);
    // owner가 자기 자신을 내보내려 하면 409 — 팀 나가기를 써야 한다
    const self = await request(app.getHttpServer())
      .delete(`/bands/${bandId}/members/${owner.userId}`)
      .set(auth(owner.accessToken))
      .expect(409);
    expect(self.body.code).toBe("band_cannot_remove_self");
    // 멤버가 아닌 사용자는 404
    const stranger = await secondUser("not-a-member");
    const notFound = await request(app.getHttpServer())
      .delete(`/bands/${bandId}/members/${stranger.userId}`)
      .set(auth(owner.accessToken))
      .expect(404);
    expect(notFound.body.code).toBe("band_member_not_found");
    // UUID가 아니면 400
    await request(app.getHttpServer())
      .delete(`/bands/${bandId}/members/not-a-uuid`)
      .set(auth(owner.accessToken))
      .expect(400);

    // 이전 후 새 owner가 이전 owner를 내보낼 수 있다
    await request(app.getHttpServer())
      .post(`/bands/${bandId}/transfer`)
      .set(auth(owner.accessToken))
      .send({ userId: member.userId })
      .expect(204);
    await request(app.getHttpServer())
      .delete(`/bands/${bandId}/members/${owner.userId}`)
      .set(auth(member.accessToken))
      .expect(204);
  });

  it("DELETE .../members/me는 여전히 탈퇴로 동작한다 (라우트 순서)", async () => {
    const bandId = await createBand(owner.accessToken);
    const member = await secondUser("leaver");
    await db.insert(bandMembers).values({ bandId, userId: member.userId, role: "member" });
    await request(app.getHttpServer())
      .delete(`/bands/${bandId}/members/me`)
      .set(auth(member.accessToken))
      .expect(204);
  });

  it("본인 파트를 설정하고 해제한다", async () => {
    const bandId = await createBand(owner.accessToken);
    const set = await request(app.getHttpServer())
      .patch(`/bands/${bandId}/members/me`)
      .set(auth(owner.accessToken))
      .send({ part: "guitar" })
      .expect(200);
    expect(set.body).toMatchObject({ id: owner.userId, role: "owner", part: "guitar" });

    const cleared = await request(app.getHttpServer())
      .patch(`/bands/${bandId}/members/me`)
      .set(auth(owner.accessToken))
      .send({ part: null })
      .expect(200);
    expect(cleared.body.part).toBeNull();

    const custom = await request(app.getHttpServer())
      .patch(`/bands/${bandId}/members/me`)
      .set(auth(owner.accessToken))
      .send({ part: "  Synth " })
      .expect(200);
    expect(custom.body.part).toBe("Synth");
  });

  it("21자 이상·필드 없음은 400, 비멤버는 403", async () => {
    const bandId = await createBand(owner.accessToken);
    await request(app.getHttpServer())
      .patch(`/bands/${bandId}/members/me`)
      .set(auth(owner.accessToken))
      .send({ part: "a".repeat(21) })
      .expect(400);
    await request(app.getHttpServer())
      .patch(`/bands/${bandId}/members/me`)
      .set(auth(owner.accessToken))
      .send({})
      .expect(400);
    const stranger = await secondUser("stranger-part");
    await request(app.getHttpServer())
      .patch(`/bands/${bandId}/members/me`)
      .set(auth(stranger.accessToken))
      .send({ part: "bass" })
      .expect(403);
  });

  it("이름이 비면 400, 토큰 없으면 401", async () => {
    await request(app.getHttpServer()).post("/bands").set(auth(owner.accessToken)).send({ name: "  " }).expect(400);
    await request(app.getHttpServer()).get("/bands").expect(401);
  });

  it("403 본문에 code가 실린다", async () => {
    const bandId = await createBand(owner.accessToken);
    const member = await secondUser("coded-member");
    await db.insert(bandMembers).values({ bandId, userId: member.userId, role: "member" });
    const stranger = await secondUser("coded-stranger");
    const forbidden = await request(app.getHttpServer())
      .get(`/bands/${bandId}/members`)
      .set(auth(stranger.accessToken))
      .expect(403);
    expect(forbidden.body.code).toBe("band_forbidden");
    const ownerOnly = await request(app.getHttpServer())
      .post(`/bands/${bandId}/invites`)
      .set(auth(member.accessToken))
      .expect(403);
    expect(ownerOnly.body.code).toBe("band_owner_only");
  });

  it("삭제된 밴드는 목록에서 빠지고 모든 밴드 스코프 라우트가 403 band_forbidden", async () => {
    const bandId = await createBand(owner.accessToken);
    await db.update(bands).set({ deletedAt: new Date() }).where(eq(bands.id, bandId));

    const mine = await request(app.getHttpServer()).get("/bands").set(auth(owner.accessToken)).expect(200);
    expect(mine.body).toHaveLength(0);

    const members = await request(app.getHttpServer())
      .get(`/bands/${bandId}/members`)
      .set(auth(owner.accessToken))
      .expect(403);
    expect(members.body.code).toBe("band_forbidden");
    await request(app.getHttpServer())
      .get(`/bands/${bandId}/sessions`)
      .set(auth(owner.accessToken))
      .expect(403);
  });

  describe("이름 변경", () => {
    it("owner는 이름을 바꾼다 (trim, 1~50자)", async () => {
      const bandId = await createBand(owner.accessToken);
      const res = await request(app.getHttpServer())
        .patch(`/bands/${bandId}`)
        .set(auth(owner.accessToken))
        .send({ name: "  Saturday Night  " })
        .expect(200);
      expect(res.body).toMatchObject({ id: bandId, name: "Saturday Night", memberCount: 1 });
      await request(app.getHttpServer())
        .patch(`/bands/${bandId}`)
        .set(auth(owner.accessToken))
        .send({ name: "   " })
        .expect(400);
      await request(app.getHttpServer())
        .patch(`/bands/${bandId}`)
        .set(auth(owner.accessToken))
        .send({ name: "a".repeat(51) })
        .expect(400);
    });

    it("member는 403 band_owner_only", async () => {
      const bandId = await createBand(owner.accessToken);
      const member = await secondUser("renamer");
      await db.insert(bandMembers).values({ bandId, userId: member.userId, role: "member" });
      const res = await request(app.getHttpServer())
        .patch(`/bands/${bandId}`)
        .set(auth(member.accessToken))
        .send({ name: "Nope" })
        .expect(403);
      expect(res.body.code).toBe("band_owner_only");
    });
  });

  describe("소유권 이전", () => {
    it("owner가 member에게 넘기면 역할이 교체된다", async () => {
      const bandId = await createBand(owner.accessToken);
      const member = await secondUser("heir");
      await db.insert(bandMembers).values({ bandId, userId: member.userId, role: "member" });
      await request(app.getHttpServer())
        .post(`/bands/${bandId}/transfer`)
        .set(auth(owner.accessToken))
        .send({ userId: member.userId })
        .expect(204);
      const members = await request(app.getHttpServer())
        .get(`/bands/${bandId}/members`)
        .set(auth(owner.accessToken))
        .expect(200);
      const roles = Object.fromEntries(members.body.map((m: { id: string; role: string }) => [m.id, m.role]));
      expect(roles[owner.userId]).toBe("member");
      expect(roles[member.userId]).toBe("owner");
      // 이전 owner는 이제 owner 전용 작업을 못 한다
      await request(app.getHttpServer())
        .patch(`/bands/${bandId}`)
        .set(auth(owner.accessToken))
        .send({ name: "X" })
        .expect(403);
    });

    it("대상 검증: 본인 409, 비멤버 404, member 호출 403, UUID 아님 400", async () => {
      const bandId = await createBand(owner.accessToken);
      const member = await secondUser("plain-2");
      await db.insert(bandMembers).values({ bandId, userId: member.userId, role: "member" });
      const stranger = await secondUser("outsider");

      const self = await request(app.getHttpServer())
        .post(`/bands/${bandId}/transfer`)
        .set(auth(owner.accessToken))
        .send({ userId: owner.userId })
        .expect(409);
      expect(self.body.code).toBe("band_transfer_self");

      const notFound = await request(app.getHttpServer())
        .post(`/bands/${bandId}/transfer`)
        .set(auth(owner.accessToken))
        .send({ userId: stranger.userId })
        .expect(404);
      expect(notFound.body.code).toBe("band_member_not_found");

      await request(app.getHttpServer())
        .post(`/bands/${bandId}/transfer`)
        .set(auth(member.accessToken))
        .send({ userId: owner.userId })
        .expect(403);

      await request(app.getHttpServer())
        .post(`/bands/${bandId}/transfer`)
        .set(auth(owner.accessToken))
        .send({ userId: "not-a-uuid" })
        .expect(400);
    });

    it("동시에 두 번 이전해도 owner는 한 명만 남는다 (race-safe)", async () => {
      const bandId = await createBand(owner.accessToken);
      const a = await secondUser("racer-a");
      const b = await secondUser("racer-b");
      await db.insert(bandMembers).values([
        { bandId, userId: a.userId, role: "member" },
        { bandId, userId: b.userId, role: "member" },
      ]);

      // 두 요청이 각자 새 커넥션을 여느라 사실상 직렬화되지 않도록, 앱의 커넥션 풀을
      // 미리 데워 둔다 (콜드 풀에서는 첫 요청이 유일한 유휴 커넥션을 차지해 두 번째가
      // TCP connect 동안 뒤로 밀리면서 레이스가 재현되지 않는다).
      const appDb = app.get<Db>(DB);
      await Promise.all(Array.from({ length: 6 }, () => appDb.execute(sql`select 1`)));

      const [first, second] = await Promise.all([
        request(app.getHttpServer())
          .post(`/bands/${bandId}/transfer`)
          .set(auth(owner.accessToken))
          .send({ userId: a.userId })
          .then((r) => ({ status: r.status, body: r.body })),
        request(app.getHttpServer())
          .post(`/bands/${bandId}/transfer`)
          .set(auth(owner.accessToken))
          .send({ userId: b.userId })
          .then((r) => ({ status: r.status, body: r.body })),
      ]);

      const statuses = [first.status, second.status].sort();
      expect(statuses).toEqual([204, 403]);
      const loser = first.status === 403 ? first : second;
      expect(loser.body.code).toBe("band_owner_only");

      const members = await request(app.getHttpServer())
        .get(`/bands/${bandId}/members`)
        .set(auth(owner.accessToken))
        .expect(200);
      const owners = members.body.filter((m: { role: string }) => m.role === "owner");
      expect(owners).toHaveLength(1);
    });
  });

  describe("밴드 삭제 (soft)", () => {
    it("owner가 지우면 행은 남고 목록·라우트에서 사라진다", async () => {
      const bandId = await createBand(owner.accessToken);
      await request(app.getHttpServer())
        .delete(`/bands/${bandId}`)
        .set(auth(owner.accessToken))
        .expect(204);
      const row = await db.query.bands.findFirst({ where: eq(bands.id, bandId) });
      expect(row?.deletedAt).not.toBeNull();
      const mine = await request(app.getHttpServer()).get("/bands").set(auth(owner.accessToken)).expect(200);
      expect(mine.body).toHaveLength(0);
      const again = await request(app.getHttpServer())
        .delete(`/bands/${bandId}`)
        .set(auth(owner.accessToken))
        .expect(403);
      expect(again.body.code).toBe("band_forbidden");
    });

    it("member는 403 band_owner_only", async () => {
      const bandId = await createBand(owner.accessToken);
      const member = await secondUser("deleter");
      await db.insert(bandMembers).values({ bandId, userId: member.userId, role: "member" });
      const res = await request(app.getHttpServer())
        .delete(`/bands/${bandId}`)
        .set(auth(member.accessToken))
        .expect(403);
      expect(res.body.code).toBe("band_owner_only");
    });
  });
});
