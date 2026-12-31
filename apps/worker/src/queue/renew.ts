import { sql } from "kysely";
import { hasAccess } from "../auth/access";
import type { Actor } from "../auth/actor";
import { createDb } from "../db/client";
import type { Lease } from "./claim";
import { CLAIM_SECONDS, holdsClaim } from "./claim-conditions";
import { failureSql, successSql, timeSql, write } from "./result";

export interface RenewInput {
  idempotency_key: string;
  attempt_id: string;
  claim_id: string;
}

/** Extend a current claim from now. It keeps its ID and the policy it was granted with. */
export async function renew(database: D1Database, actor: Actor, input: RenewInput) {
  const db = createDb(database);
  const { teamId } = actor;
  return write<Lease>(database, actor, "renew", input, (executionId) => ({
    mutations: [
      sql`
        update attempt set
          expires_at = unixepoch() + ${CLAIM_SECONDS},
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
            'claim_id', attempt.claim_id,
            'expires_at', ${timeSql(sql`attempt.expires_at`)},
            'policy', attempt.policy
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
