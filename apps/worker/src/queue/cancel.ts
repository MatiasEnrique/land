import { sql } from "kysely";
import { hasAccess } from "../auth/access";
import type { Actor } from "../auth/actor";
import { createDb } from "../db/client";
import { failureSql, successSql, write } from "./result";

export interface CancelInput {
  idempotency_key: string;
  attempt_id: string;
}

export interface Cancellation {
  attempt_id: string;
  state: "cancelled";
}

/** Withdraw an attempt of the author until a publication takes it. Any claim is lost. */
export async function cancel(database: D1Database, actor: Actor, input: CancelInput) {
  const db = createDb(database);
  const { teamId, userId } = actor;
  return write<Cancellation>(database, actor, "cancel", input, (executionId) => ({
    mutations: [
      sql`
        update attempt set
          state = 'cancelled',
          claim_id = null,
          claimed_by_grant_id = null,
          expires_at = null,
          policy = null,
          ended_at = unixepoch(),
          execution_id = ${executionId}
        where team_id = ${teamId}
          and attempt_id = ${input.attempt_id}
          and author_id = ${userId}
          and state in ('queued', 'claimed')
          and ${hasAccess(actor)}`.compile(db),
    ],
    result: sql`coalesce(
      (
        select case
          when attempt.author_id <> ${userId} then ${failureSql("forbidden")}
          when attempt.execution_id = ${executionId} then ${successSql(sql`json_object(
            'attempt_id', attempt.attempt_id,
            'state', attempt.state
          )`)}
          else ${failureSql("invalid_state")}
        end
        from attempt
        where attempt.team_id = ${teamId} and attempt.attempt_id = ${input.attempt_id}
      ),
      ${failureSql("not_found")}
    )`,
  }));
}
