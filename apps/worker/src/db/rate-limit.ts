import { sql } from "kysely";
import { createDb } from "./client";

export interface RateLimit {
  name: string;
  limit: number;
  /** Seconds that a window lasts. */
  window: number;
}

/**
 * Count a use and return the seconds to wait when it exceeds the limit. The counter is
 * shared between instances. Its key is a keyed digest, so the table never stores who it is.
 */
export async function consume(
  database: D1Database,
  secret: string,
  { name, limit, window }: RateLimit,
  subject: string,
) {
  const key = await digest(secret, JSON.stringify([name, subject]));
  const now = sql<number>`unixepoch()`;
  const row = await createDb(database)
    .insertInto("rate_limit")
    .values({ key, count: 1, resets_at: sql<number>`unixepoch() + ${window}` })
    .onConflict((conflict) =>
      conflict.column("key").doUpdateSet({
        count: sql<number>`iif(rate_limit.resets_at <= unixepoch(), 1, rate_limit.count + 1)`,
        resets_at: sql<number>`iif(
          rate_limit.resets_at <= unixepoch(), excluded.resets_at, rate_limit.resets_at
        )`,
      }),
    )
    .returning(["count", sql<number>`resets_at - ${now}`.as("retry_after")])
    .executeTakeFirstOrThrow();
  return row.count > limit ? Math.max(1, row.retry_after) : null;
}

async function digest(secret: string, value: string) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(`land:rate-limit:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(value));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}
