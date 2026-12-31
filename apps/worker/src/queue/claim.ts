import { sql } from "kysely";
import { hasAccess } from "../auth/access";
import type { Actor } from "../auth/actor";
import { createDb } from "../db/client";
import type { Policy } from "../db/schema";
import { CLAIM_SECONDS, isAvailable } from "./claim-conditions";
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

/** Reserve an attempt that is queued or whose previous claim expired. */
export async function claim(database: D1Database, actor: Actor, input: ClaimInput) {
  const db = createDb(database);
  const { teamId, grantId } = actor;
  const claimId = crypto.randomUUID();
  return write<Lease>(database, actor, "claim", input, (executionId) => ({
    mutations: [
      sql`
        update attempt set
          state = 'claimed',
          claim_id = ${claimId},
          claimed_by_grant_id = ${grantId},
          expires_at = unixepoch() + ${CLAIM_SECONDS},
          policy = (select policy from organization where id = ${teamId}),
          execution_id = ${executionId}
        where team_id = ${teamId}
          and attempt_id = ${input.attempt_id}
          and ${isAvailable}
          and ${hasAccess(actor)}`.compile(db),
    ],
    result: sql`coalesce(
      (
        select iif(
          attempt.execution_id = ${executionId},
          ${successSql(sql`json_object(
            'attempt_id', attempt.attempt_id,
            'claim_id', attempt.claim_id,
            'expires_at', ${timeSql(sql`attempt.expires_at`)},
            'policy', attempt.policy
          )`)},
          ${failureSql("unavailable")}
        )
        from attempt
        where attempt.team_id = ${teamId} and attempt.attempt_id = ${input.attempt_id}
      ),
      ${failureSql("not_found")}
    )`,
  }));
}
