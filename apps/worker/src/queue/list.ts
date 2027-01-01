import { sql } from "kysely";
import type { SqlBool } from "kysely";
import type { Actor } from "../auth/actor";
import type { AttemptState, Queue } from "../db/schema";
import { DEFAULT_PAGE_SIZE, isPageSize, readPage } from "./attempt";
import type { Page } from "./attempt";
import { effectiveState, isAvailable } from "./claim-conditions";
import { openCursor, signCursor } from "./cursor";
import { isBranchRef, isCanonicalRepo } from "./identifiers";
import { failure } from "./result";
import type { Result } from "./result";

export interface ListInput {
  queue?: Queue | undefined;
  repo?: string | undefined;
  target_ref?: string | undefined;
  state?: AttemptState | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
}

/** Corrections go first, then the oldest implementation. */
type SortKey = [isFirstAttempt: 0 | 1, firstQueuedAt: number, attemptId: string];

const isFirstAttempt = sql<SqlBool>`(attempt.retry_of is null)`;
const age = sql`attempt.first_queued_at, attempt.attempt_id`;

/** Read one queue of the team in one effective state. By default, what can be integrated now. */
export async function list(
  database: D1Database,
  actor: Actor,
  {
    queue = "merge",
    repo,
    target_ref: targetRef,
    state = "queued",
    limit = DEFAULT_PAGE_SIZE,
    cursor,
  }: ListInput,
  cursorSecret: string,
): Promise<Result<Page>> {
  if (
    !isPageSize(limit) ||
    (repo !== undefined && !isCanonicalRepo(repo)) ||
    (targetRef !== undefined && !isBranchRef(targetRef))
  ) {
    return failure("invalid_input");
  }
  const scope = ["list", actor.teamId, queue, repo ?? null, targetRef ?? null, state];
  const conditions = [sql<SqlBool>`attempt.queue = ${queue}`, isInState(state)];
  if (repo !== undefined) {
    conditions.push(sql`attempt.repo = ${repo}`);
  }
  if (targetRef !== undefined) {
    conditions.push(sql`attempt.target_ref = ${targetRef}`);
  }

  let order = sql`${isFirstAttempt}, ${age}`;
  if (cursor !== undefined) {
    const sortKey = await openCursor(cursorSecret, scope, cursor);
    if (sortKey === undefined) {
      return failure("invalid_cursor");
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Land signed this text.
    const [afterCorrections, firstQueuedAt, attemptId] = JSON.parse(sortKey) as SortKey;
    const isOlder = sql<SqlBool>`(${age}) > (${firstQueuedAt}, ${attemptId})`;
    if (afterCorrections === 1) {
      // With the first column fixed, SQLite seeks to the exact position in the index.
      conditions.push(sql`${isFirstAttempt} = 1 and ${isOlder}`);
      order = age;
    } else {
      conditions.push(sql`(${isFirstAttempt} = 1 or ${isOlder})`);
    }
  }
  return readPage(
    database,
    actor,
    { conditions, order, sortKey: sql`json_array(${isFirstAttempt}, ${age})`, limit },
    (sortKey) => signCursor(cursorSecret, scope, sortKey),
  );
}

/** Compares the stored state too, so SQLite can use the indexes that start with it. */
function isInState(state: AttemptState) {
  return state === "queued"
    ? sql<SqlBool>`attempt.state in ('queued', 'claimed') and ${isAvailable}`
    : sql<SqlBool>`attempt.state = ${state} and ${effectiveState} = ${state}`;
}
