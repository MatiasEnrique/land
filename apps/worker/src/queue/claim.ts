import { sql } from "kysely";
import { administersTeam, hasAccess } from "../auth/access";
import type { Actor } from "../auth/actor";
import { createDb } from "../db/client";
import type { Policy } from "../db/schema";
import { isAvailable, newExpiry } from "./claim-conditions";
import { failureSql, successSql, timeSql, write } from "./result";

export interface ClaimInput {
  idempotency_key: string;
  attempt_id: string;
}

export interface Lease {
  attempt_id: string;
  claim_id: string;
  expires_at: string;
  policy: Policy;
}

/**
 * Reserve an attempt that is queued or whose previous claim expired. Any member can integrate.
 * Only the administration of the team reviews, so nobody takes their own change out of review.
 */
export async function claim(database: D1Database, actor: Actor, input: ClaimInput) {
  const db = createDb(database);
  const { teamId, userId, grantId } = actor;
  const claimId = crypto.randomUUID();
  const canWorkOn = sql`(attempt.queue = 'merge' or ${administersTeam(userId, teamId)})`;
  return write<Lease>(database, actor, "claim", input, (executionId) => ({
    mutations: [
      sql`
        update attempt set
          state = 'claimed',
          claim_id = ${claimId},
          claimed_by_grant_id = ${grantId},
          expires_at = ${newExpiry},
          policy = (select policy from organization where id = ${teamId}),
          execution_id = ${executionId}
        where team_id = ${teamId}
          and attempt_id = ${input.attempt_id}
          and ${isAvailable}
          and ${canWorkOn}
          and ${hasAccess(actor)}`.compile(db),
    ],
    result: sql`coalesce(
      (
        select case
          when attempt.execution_id = ${executionId} then ${successSql(sql`json_object(
            'attempt_id', attempt.attempt_id,
            'claim_id', attempt.claim_id,
            'expires_at', ${timeSql(sql`attempt.expires_at`)},
            'policy', attempt.policy
          )`)}
          when not ${canWorkOn} then ${failureSql("forbidden")}
          else ${failureSql("unavailable")}
        end
        from attempt
        where attempt.team_id = ${teamId} and attempt.attempt_id = ${input.attempt_id}
      ),
      ${failureSql("not_found")}
    )`,
  }));
}
