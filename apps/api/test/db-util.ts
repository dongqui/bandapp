import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import pg from "pg";
import * as schema from "../src/infra/db/schema.js";
import type { Db } from "../src/infra/db/db.module.js";

export function createTestDb(): Db {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  return drizzle(new pg.Pool({ connectionString: url }), { schema });
}

export async function truncateAll(db: Db): Promise<void> {
  await db.execute(
    sql`TRUNCATE notifications, notification_settings, push_tokens, comment_read_marks, support_requests, analysis_runs, analysis_charges, extra_purchases, billing_events, comments, takes, recordings, sessions, band_invites, band_members, bands, billing_pools, auth_sessions, user_identities, users CASCADE`,
  );
}
