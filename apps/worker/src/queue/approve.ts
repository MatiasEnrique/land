import { sql } from "kysely";
import { administersTeam, hasAccess } from "../auth/access";
import type { Actor } from "../auth/actor";
import { createDb } from "../db/client";
import { holdsClaim } from "./claim-conditions";
import { failureSql, successSql, write } from "./result";

export interface ApproveInput {
  idempotency_key: string;
  attempt_id: string;
  claim_id: string;
}

export interface Approval {
  attempt_id: string;
  queue: "merge";
  state: "queued";
  repo: string;
  target_ref: string;
}

/**
 * Move a reviewed attempt to the merge queue. It keeps its dates, so it keeps its priority. The
 * approval is for this exact commit: a correction is another attempt and starts in review.
 */
export async function approve(database: D1Database, actor: Actor, input: ApproveInput) {
  const db = createDb(database);
  const { teamId, userId } = actor;
  const canApprove = administersTeam(userId, teamId);
  return write<Approval>(database, actor, "approve", input, (executionId) => ({
    mutations: [
      sql`
        update attempt set
          queue = 'merge',
          state = 'queued',
          claim_id = null,
          claimed_by_grant_id = null,
          expires_at = null,
          policy = null,
          execution_id = ${executionId}
        where team_id = ${teamId}
          and attempt_id = ${input.attempt_id}
          and queue = 'review'
          and ${holdsClaim(actor, input.claim_id)}
          and ${canApprove}
          and ${hasAccess(actor)}`.compile(db),
    ],
    result: sql`coalesce(
      (
        select case
          when attempt.execution_id = ${executionId} then ${successSql(sql`json_object(
            'attempt_id', attempt.attempt_id,
            'queue', attempt.queue,
            'state', attempt.state,
            'repo', attempt.repo,
            'target_ref', attempt.target_ref
          )`)}
          when not ${canApprove} then ${failureSql("forbidden")}
          when attempt.queue <> 'review' then ${failureSql("invalid_state")}
          else ${failureSql("claim_lost")}
        end
        from attempt
        where attempt.team_id = ${teamId} and attempt.attempt_id = ${input.attempt_id}
      ),
      ${failureSql("not_found")}
    )`,
  }));
}
