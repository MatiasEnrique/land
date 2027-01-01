import { sql } from "kysely";
import type { SqlBool } from "kysely";
import { hasAccess, needsReview } from "../auth/access";
import type { Actor } from "../auth/actor";
import { createDb } from "../db/client";
import type { WriteExecution } from "../db/receipts";
import type { AttemptState, Queue } from "../db/schema";
import { effectiveState } from "./claim-conditions";
import { isBranchRef, isCanonicalRepo } from "./identifiers";
import { failure, failureSql, inconsistentSql, successSql, write } from "./result";
import type { Result } from "./result";

export interface SubmitInput {
  idempotency_key: string;
  repo: string;
  source_ref: string;
  source_sha: string;
  target_ref: string;
  retry_of?: string | undefined;
}

export interface Submission {
  implementation_id: string;
  attempt_id: string;
  queue: Queue;
  state: AttemptState;
  created: boolean;
}

/** A receipt from before the review queue does not say which queue the attempt entered. */
type StoredSubmission = Omit<Submission, "queue"> & { queue?: Queue };

/** Queue an exact version, or return the attempt that already holds it. */
export async function submit(
  database: D1Database,
  actor: Actor,
  input: SubmitInput,
): Promise<Result<Submission>> {
  const { repo, source_ref: sourceRef, target_ref: targetRef, retry_of: retryOf } = input;
  if (!isCanonicalRepo(repo) || !isBranchRef(sourceRef) || !isBranchRef(targetRef)) {
    return failure("invalid_input");
  }
  const result = await write<StoredSubmission>(database, actor, "submit", input, (executionId) =>
    retryOf === undefined
      ? firstAttempt(database, actor, input, executionId)
      : correction(database, actor, input, retryOf, executionId),
  );
  return result.ok ? { ok: true, data: { queue: "merge", ...result.data } } : result;
}

function firstAttempt(
  database: D1Database,
  actor: Actor,
  input: SubmitInput,
  executionId: string,
): WriteExecution {
  return {
    mutations: [
      sql`
        insert into attempt (
          team_id, attempt_id, implementation_id, attempt_number, author_id,
          repo, source_ref, source_sha, target_ref,
          first_queued_at, queued_at, queue, state, execution_id
        )
        select ${actor.teamId}, ${crypto.randomUUID()}, ${crypto.randomUUID()}, 1, ${actor.userId},
          ${input.repo}, ${input.source_ref}, ${input.source_sha}, ${input.target_ref},
          unixepoch(), unixepoch(), ${entryQueue(actor)}, 'queued', ${executionId}
        where ${hasAccess(actor)}
        on conflict do nothing`.compile(createDb(database)),
    ],
    result: sql`coalesce(
      (select ${submissionSql(executionId)} from attempt where ${holdsVersion(actor, input)}),
      ${inconsistentSql}
    )`,
  };
}

/**
 * The successor of a conflict. It keeps the implementation, the author and the priority. It is
 * another commit, so the approval of the previous one does not count.
 */
function correction(
  database: D1Database,
  actor: Actor,
  input: SubmitInput,
  retryOf: string,
  executionId: string,
): WriteExecution {
  const { teamId, userId } = actor;
  const isPrevious = sql<SqlBool>`(
    previous.team_id = ${teamId} and previous.attempt_id = ${retryOf}
  )`;
  const isCorrectable = sql<SqlBool>`(
    previous.state = 'conflict'
    and previous.repo = ${input.repo}
    and previous.target_ref = ${input.target_ref}
  )`;
  return {
    mutations: [
      // The unique indexes discard a second successor and a version that is already taken.
      sql`
        insert into attempt (
          team_id, attempt_id, implementation_id, attempt_number, author_id,
          repo, source_ref, source_sha, target_ref,
          first_queued_at, queued_at, retry_of, queue, state, execution_id
        )
        select previous.team_id, ${crypto.randomUUID()}, previous.implementation_id,
          previous.attempt_number + 1, previous.author_id,
          previous.repo, ${input.source_ref}, ${input.source_sha}, previous.target_ref,
          previous.first_queued_at, unixepoch(), previous.attempt_id,
          ${entryQueue(actor)}, 'queued', ${executionId}
        from attempt as previous
        where ${isPrevious}
          and previous.author_id = ${userId}
          and ${isCorrectable}
          and ${hasAccess(actor)}
        on conflict do nothing`.compile(createDb(database)),
    ],
    result: sql`coalesce(
      (
        select case
          when previous.author_id <> ${userId} then ${failureSql("forbidden")}
          when not ${isCorrectable} then ${failureSql("invalid_retry")}
          when attempt.source_sha = ${input.source_sha} then ${submissionSql(executionId)}
          when attempt.attempt_id is not null
            or exists (select 1 from attempt where ${holdsVersion(actor, input)})
            then ${failureSql("invalid_retry")}
          else ${inconsistentSql}
        end
        from attempt as previous
        left join attempt
          on attempt.team_id = previous.team_id and attempt.retry_of = previous.attempt_id
        where ${isPrevious}
      ),
      ${failureSql("not_found")}
    )`,
  };
}

/** Decided when the attempt enters. A later change of the setting does not move it. */
function entryQueue(author: Actor) {
  return sql<Queue>`iif(${needsReview(author)}, 'review', 'merge')`;
}

/** The active or integrated attempt of this version. The index allows only one. */
function holdsVersion({ teamId }: Actor, input: SubmitInput) {
  return sql<SqlBool>`(
    attempt.team_id = ${teamId}
    and attempt.repo = ${input.repo}
    and attempt.target_ref = ${input.target_ref}
    and attempt.source_sha = ${input.source_sha}
    and attempt.state in ('queued', 'claimed', 'publishing', 'integrated')
  )`;
}

function submissionSql(executionId: string) {
  return successSql(sql`json_object(
    'implementation_id', attempt.implementation_id,
    'attempt_id', attempt.attempt_id,
    'queue', attempt.queue,
    'state', ${effectiveState},
    'created', json(iif(attempt.execution_id = ${executionId}, 'true', 'false'))
  )`);
}
