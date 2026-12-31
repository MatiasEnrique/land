import { sql } from "kysely";
import { createDb, runBatch } from "../db/client";

const UNUSED_CLIENT_DAYS = 90;

/**
 * Delete up to `limit` identity rows of every table that no longer have any effect. Return how
 * many there were, to call it until there are none. `purgeHistory` covers the queue.
 */
export async function purgeIdentity(database: D1Database, limit: number) {
  const db = createDb(database);
  const expired = sql`julianday(expires_at) <= julianday('now')`;
  const statements = [
    sql`
      delete from authorization_request where rowid in (
        select rowid from authorization_request where expires_at <= unixepoch() limit ${limit}
      )`,
    sql`
      delete from invitation where rowid in (
        select rowid from invitation where status <> 'pending' or ${expired} limit ${limit}
      )`,
    sql`
      delete from oauth_consent where rowid in (
        select rowid from oauth_consent
        where julianday(created_at) <= julianday('now') - 1 and not exists (
          select 1 from connection
          where connection.connection_id = oauth_consent.reference_id
            and connection.authorized_at is not null
            and connection.revoked_at is null
        )
        limit ${limit}
      )`,
    sql`
      delete from oauth_client where rowid in (
        select rowid from oauth_client
        where julianday(coalesce(updated_at, created_at)) <= julianday('now') - ${UNUSED_CLIENT_DAYS}
          and not exists (
            select 1 from connection where connection.client_id = oauth_client.client_id
          )
        limit ${limit}
      )`,
    // The connection of an expired refresh token ends with it.
    ...["verification", "session", "oauth_refresh_token"].map(
      (table) => sql`
        delete from ${sql.table(table)} where rowid in (
          select rowid from ${sql.table(table)} where ${expired} limit ${limit}
        )`,
    ),
  ];
  const results = await runBatch(
    database,
    statements.map((statement) => statement.compile(db)),
  );
  return results.reduce((total, { meta }) => total + meta.changes, 0);
}
