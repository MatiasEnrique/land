import { sql } from "kysely";
import { hasAccess } from "../auth/access";
import type { Actor } from "../auth/actor";
import { createDb } from "../db/client";
import type { ConflictReason } from "../db/schema";
import { holdsClaim } from "./claim-conditions";
import { failureSql, successSql, write } from "./result";

export interface ConflictInput {
  idempotency_key: string;
  attempt_id: string;
  claim_id: string;
  reason: ConflictReason;
}

export interface Conflicted {
  attempt_id: string;
  state: "conflict";
}

/**
 * Close a claimed attempt that cannot be integrated, or that did not pass its review. Only its
 * author can send a successor.
 */
export async function conflict(database: D1Database, actor: Actor, input: ConflictInput) {
  const db = createDb(database);
  const { teamId } = actor;
  return write<Conflicted>(database, actor, "conflict", input, (executionId) => ({
    mutations: [
      sql`
        update attempt set
          state = 'conflict',
          reason = ${input.reason},
          claim_id = null,
          claimed_by_grant_id = null,
          expires_at = null,
          policy = null,
          ended_at = unixepoch(),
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
