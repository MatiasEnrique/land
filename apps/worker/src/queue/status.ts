import { sql } from "kysely";
import type { Actor } from "../auth/actor";
import { DEFAULT_PAGE_SIZE, isPageSize, readPage } from "./attempt";
import type { Page } from "./attempt";
import { openCursor, signCursor } from "./cursor";
import { failure } from "./result";
import type { Result } from "./result";

export interface StatusInput {
  implementation_id: string;
  limit?: number | undefined;
  cursor?: string | undefined;
}

/** Read the attempts of an implementation, the most recent first. */
export async function status(
  database: D1Database,
  actor: Actor,
  { implementation_id: implementationId, limit = DEFAULT_PAGE_SIZE, cursor }: StatusInput,
  cursorSecret: string,
): Promise<Result<Page>> {
  if (!isPageSize(limit)) {
    return failure("invalid_input");
  }
  const scope = ["status", actor.teamId, implementationId];
  const conditions = [sql<boolean>`attempt.implementation_id = ${implementationId}`];
  if (cursor !== undefined) {
    const sortKey = await openCursor(cursorSecret, scope, cursor);
    if (sortKey === undefined) {
      return failure("invalid_cursor");
    }
    conditions.push(sql<boolean>`attempt.attempt_number < ${Number(sortKey)}`);
  }
  const page = await readPage(
    database,
    actor,
    {
      conditions,
      // Two attempts can share the same second. Their number cannot repeat.
      order: sql`attempt.attempt_number desc`,
      sortKey: sql`cast(attempt.attempt_number as text)`,
      limit,
    },
    (sortKey) => signCursor(cursorSecret, scope, sortKey),
  );
  return page.ok && page.data.items.length === 0 ? failure("not_found") : page;
}
