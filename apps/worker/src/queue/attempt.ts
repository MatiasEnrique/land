import { sql } from "kysely";
import type { Expression, RawBuilder, SqlBool } from "kysely";
import { hasAccess } from "../auth/access";
import type { Actor } from "../auth/actor";
import { createDb, runBatch } from "../db/client";
import type { AttemptState, ConflictReason } from "../db/schema";
import { effectiveState } from "./claim-conditions";
import { publicationSql } from "./publication";
import type { Publication } from "./publication";
import { failure, timeSql } from "./result";
import type { Result } from "./result";

export interface Attempt {
  implementation_id: string;
  attempt_id: string;
  author_id: string;
  repo: string;
  source_ref: string;
  source_sha: string;
  target_ref: string;
  queue?: "review" | undefined;
  state: AttemptState;
  first_queued_at: string;
  queued_at: string;
  retry_of: string | null;
  reason: ConflictReason | null;
  expires_at: string | null;
  publication: Publication | null;
}

export interface Page {
  items: Array<Attempt>;
  next_cursor: string | null;
}

export const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;

export function isPageSize(limit: number) {
  return Number.isInteger(limit) && limit >= 1 && limit <= MAX_PAGE_SIZE;
}

/**
 * Add the queue to an attempt that is in review. Clients keep the schemas they read when they
 * connected and reject other fields, so the rest looks as it did before there were two queues.
 */
export function withQueue(fields: RawBuilder<unknown>) {
  return sql<string>`json_patch(
    ${fields},
    iif(attempt.queue = 'review', '{"queue":"review"}', '{}')
  )`;
}

/**
 * A row of `attempt` as clients see it. The schema keeps `reason` for conflicts and the
 * publication for `publishing` and `integrated`. An expired claim has no visible expiry.
 */
const attemptSql = withQueue(sql`json_object(
  'implementation_id', attempt.implementation_id,
  'attempt_id', attempt.attempt_id,
  'author_id', attempt.author_id,
  'repo', attempt.repo,
  'source_ref', attempt.source_ref,
  'source_sha', attempt.source_sha,
  'target_ref', attempt.target_ref,
  'state', ${effectiveState},
  'first_queued_at', ${timeSql(sql`attempt.first_queued_at`)},
  'queued_at', ${timeSql(sql`attempt.queued_at`)},
  'retry_of', attempt.retry_of,
  'reason', attempt.reason,
  'expires_at', iif(${effectiveState} = 'claimed', ${timeSql(sql`attempt.expires_at`)}, null),
  'publication', json((
    select ${publicationSql}
    from publication
    where publication.team_id = attempt.team_id
      and publication.publication_id = attempt.publication_id
  ))
)`);

export interface PageQuery {
  /** Added to the team and access conditions. */
  conditions: Array<Expression<SqlBool>>;
  order: Expression<unknown>;
  /** JSON with the position of a row in that order. */
  sortKey: Expression<unknown>;
  limit: number;
}

/** Read one page of the team. `sign` turns the sort key of the last row into a cursor. */
export async function readPage(
  database: D1Database,
  actor: Actor,
  { conditions, order, sortKey, limit }: PageQuery,
  sign: (sortKey: string) => Promise<string>,
): Promise<Result<Page>> {
  const db = createDb(database);
  const inTeam = sql<SqlBool>`attempt.team_id = ${actor.teamId}`;
  // One transaction, so an empty page and a lost access cannot be confused.
  const results = await runBatch(database, [
    sql`select ${hasAccess(actor)} as allowed`.compile(db),
    // The extra row tells whether another page follows.
    sql`
      select ${attemptSql} as item, ${sortKey} as sort_key
      from attempt
      where ${sql.join([inTeam, hasAccess(actor), ...conditions], sql` and `)}
      order by ${order}
      limit ${limit + 1}`.compile(db),
  ]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The columns selected above.
  const [access, { results: rows }] = results as [
    D1Result<{ allowed: number }>,
    D1Result<{ item: string; sort_key: string }>,
  ];
  if (access.results[0]?.allowed !== 1) {
    return failure("forbidden");
  }
  const last = rows.length > limit ? rows[limit - 1] : undefined;
  return {
    ok: true,
    data: {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `attemptSql` builds it.
      items: rows.slice(0, limit).map((row) => JSON.parse(row.item) as Attempt),
      next_cursor: last === undefined ? null : await sign(last.sort_key),
    },
  };
}
