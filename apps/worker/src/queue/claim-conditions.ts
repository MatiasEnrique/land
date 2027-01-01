import { sql } from "kysely";
import type { SqlBool } from "kysely";
import { administersTeam } from "../auth/access";
import type { Actor } from "../auth/actor";
import type { AttemptState } from "../db/schema";

/** Seconds a claim lasts to integrate. Clients should renew it every two minutes. */
export const MERGE_CLAIM_SECONDS = 300;
/** A review waits for other agents, so its claim lasts long enough to read a whole change. */
export const REVIEW_CLAIM_SECONDS = 3600;

/** When a claim taken or renewed now expires. */
export const newExpiry = sql<number>`unixepoch() + iif(
  attempt.queue = 'review', ${REVIEW_CLAIM_SECONDS}, ${MERGE_CLAIM_SECONDS}
)`;

/** A claim is valid while `now < expires_at`. At that exact second it has already expired. */
const expired = sql<SqlBool>`(attempt.state = 'claimed' and attempt.expires_at <= unixepoch())`;

/** Someone can take the attempt. */
export const isAvailable = sql<SqlBool>`(attempt.state = 'queued' or ${expired})`;

/** The state clients see. An expired claim is `queued` even if the row was not updated. */
export const effectiveState = sql<AttemptState>`iif(${expired}, 'queued', attempt.state)`;

/**
 * Any member can integrate. Only the administration of the team reviews, so the members whose
 * changes it reviews cannot approve them. Who stops administering it can only release its claims.
 */
export function canWorkOn({ userId, teamId }: Actor) {
  return sql<SqlBool>`(attempt.queue = 'merge' or ${administersTeam(userId, teamId)})`;
}

/** The connection holds this exact claim and it is still valid. */
export function holdsClaim({ grantId }: Actor, claimId: string) {
  return sql<SqlBool>`(
    attempt.state = 'claimed'
    and attempt.claim_id = ${claimId}
    and attempt.claimed_by_grant_id = ${grantId}
    and attempt.expires_at > unixepoch()
  )`;
}
