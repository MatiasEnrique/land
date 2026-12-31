import { sql } from "kysely";
import { createDb, runBatch } from "../db/client";

const DAY = 24 * 60 * 60;
/** Seconds that closed history is kept after its last close. */
const HISTORY_SECONDS = 90 * DAY;

export interface Purged {
  receipts: number;
  attempts: number;
  publications: number;
  rate_limits: number;
  connections: number;
}

/**
 * Delete history that is no longer retained, for a maintenance task of the operator. Each call
 * removes up to `limit` rows of every table, or `limit` whole implementations for attempts.
 * Call it until every count is zero. No operation of the queue depends on it.
 */
export async function purgeHistory(database: D1Database, limit: number): Promise<Purged> {
  // SQLite reads a negative limit as no limit.
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError("limit must be a positive integer");
  }
  const db = createDb(database);
  const results = await runBatch(
    database,
    [
      sql`
        delete from receipt where rowid in (
          select rowid from receipt where expires_at <= unixepoch() limit ${limit}
        )`,
      // Whole implementations: a correction and the conflict it answers go together, so their
      // foreign key holds. The attempt that nobody corrected is the last one to close. An open
      // one has no `ended_at` and keeps the whole chain.
      sql`
        delete from attempt where (team_id, implementation_id) in (
          select last.team_id, last.implementation_id
          from attempt as last indexed by attempt_ended_at_idx
          where last.ended_at < unixepoch() - ${HISTORY_SECONDS}
            and not exists (
              select 1 from attempt as correction
              where correction.team_id = last.team_id and correction.retry_of = last.attempt_id
            )
          limit ${limit}
        )`,
      // `items_json` has no foreign key. An attempt returned by a rejection is still named there.
      // The join starts from the items, to find each attempt by its key.
      sql`
        delete from publication where rowid in (
          select publication.rowid from publication
          where publication.outcome <> 'pending'
            and publication.finished_at < unixepoch() - ${HISTORY_SECONDS}
            and not exists (
              select 1 from attempt
              where attempt.team_id = publication.team_id
                and attempt.publication_id = publication.publication_id
            )
            and not exists (
              select 1 from json_each(publication.items_json) as item
              cross join attempt on attempt.team_id = publication.team_id
                and attempt.attempt_id = item.value ->> 'attempt_id'
            )
          limit ${limit}
        )`,
      sql`
        delete from rate_limit where rowid in (
          select rowid from rate_limit where resets_at <= unixepoch() limit ${limit}
        )`,
      sql`
        delete from connection where rowid in (
          select rowid from connection
          where authorized_at is null and created_at < unixepoch() - ${DAY}
          limit ${limit}
        )`,
    ].map((statement) => statement.compile(db)),
  );
  const [receipts = 0, attempts = 0, publications = 0, rateLimits = 0, connections = 0] =
    results.map((result) => result.meta.changes);
  return { receipts, attempts, publications, rate_limits: rateLimits, connections };
}
