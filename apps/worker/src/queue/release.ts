import { sql } from "kysely";
import { hasAccess } from "../auth/access";
import type { Actor } from "../auth/actor";
import { createDb } from "../db/client";
import { holdsClaim } from "./claim-conditions";
import { failureSql, successSql, write } from "./result";

export interface ReleaseInput {
  idempotency_key: string;
  attempt_id: string;
  claim_id: string;
}

export interface Released {
  attempt_id: string;
  state: "queued";
}

/** Return a claimed attempt to the queue. It keeps its dates, so it keeps its place. */
export async function release(database: D1Database, actor: Actor, input: ReleaseInput) {
  const db = createDb(database);
  const { teamId } = actor;
  return write<Released>(database, actor, "release", input, (executionId) => ({
    mutations: [
      sql`
        update attempt set
          state = 'queued',
          claim_id = null,
          claimed_by_grant_id = null,
          expires_at = null,
          policy = null,
          execution_id = ${executionId}
        where team_id = ${teamId}
          and attempt_id = ${input.attempt_id}
          and ${holdsClaim(actor, input.claim_id)}
          and ${hasAccess(actor)}`.compile(db),
    ],
    result: sql`coalesce(
      (
        select iif(
          attempt.execution_id = ${executionId},
          ${successSql(sql`json_object(
            'attempt_id', attempt.attempt_id,
            'state', attempt.state
          )`)},
          ${failureSql("claim_lost")}
        )
        from attempt
        where attempt.team_id = ${teamId} and attempt.attempt_id = ${input.attempt_id}
      ),
      ${failureSql("not_found")}
    )`,
  }));
}
