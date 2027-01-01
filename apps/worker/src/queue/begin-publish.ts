import { sql } from "kysely";
import { hasAccess } from "../auth/access";
import type { Actor } from "../auth/actor";
import { createDb } from "../db/client";
import { effectiveState } from "./claim-conditions";
import { publicationSql } from "./publication";
import type { Publication } from "./publication";
import { failureSql, inconsistentSql, successSql, write } from "./result";

export interface BeginPublishInput {
  idempotency_key: string;
  publication_id: string;
  base_sha: string;
  candidate_sha: string;
  /** In the order of the candidate. */
  items: Array<{ attempt_id: string; claim_id: string }>;
}

/**
 * Authorize one push of a candidate. All of its attempts move to `publishing` or none does,
 * because the candidate already contains every one of them.
 */
export async function beginPublish(database: D1Database, actor: Actor, input: BeginPublishInput) {
  const db = createDb(database);
  const { teamId, grantId } = actor;
  const { publication_id: publicationId, base_sha: base, candidate_sha: candidate } = input;
  // One parameter for the whole batch. Two per item would pass the limit of D1.
  const items = JSON.stringify(
    input.items.map(({ attempt_id, claim_id }) => ({ attempt_id, claim_id })),
  );

  // One row per requested pair whose claim is current and belongs to this connection. A claim of
  // the review queue does not allow publishing. Every `cross join` below makes SQLite start from the items and find each attempt by its key.
  // It could otherwise read the whole history of the team once per item.
  const currentClaims = sql`json_each(${items}) as item
    cross join attempt on attempt.team_id = ${teamId}
      and attempt.attempt_id = item.value ->> 'attempt_id'
      and attempt.claim_id = item.value ->> 'claim_id'
      and attempt.claimed_by_grant_id = ${grantId}
      and attempt.queue = 'merge'
      and ${effectiveState} = 'claimed'`;
  const allCurrent = sql`count(*) = json_array_length(${items})`;
  const compatible = sql`(
    count(distinct attempt.attempt_id) = count(*)
    and count(distinct attempt.repo) = 1
    and count(distinct attempt.target_ref) = 1
    and count(distinct attempt.policy) = 1
    and min(length(attempt.source_sha)) = length(${base})
    and max(length(attempt.source_sha)) = length(${base})
    and length(${candidate}) = length(${base})
    and ${candidate} <> ${base}
  )`;

  return write<Publication>(database, actor, "begin_publish", input, (executionId) => {
    // Every statement after the first one trusts this row instead of the clock. The ID of the
    // publication is not enough: another execution may have created it for another batch.
    const created = sql`publication.team_id = ${teamId}
      and publication.publication_id = ${publicationId}
      and publication.execution_id = ${executionId}`;
    const linked = sql`(
      select count(*) from attempt
      where attempt.team_id = ${teamId} and attempt.publication_id = ${publicationId}
    )`;
    const moved = sql`(
      select count(*) from attempt
      where attempt.team_id = ${teamId}
        and attempt.publication_id = ${publicationId}
        and attempt.state = 'publishing'
        and attempt.execution_id = ${executionId}
        and attempt.attempt_id in (
          select item.value ->> 'attempt_id' from json_each(${items}) as item
        )
    )`;
    return {
      mutations: [
        sql`
          insert into publication (
            team_id, publication_id, repo, target_ref, base_sha, candidate_sha, policy,
            started_by_grant_id, execution_id, items_json, started_at, outcome
          )
          select ${teamId}, ${publicationId}, min(attempt.repo), min(attempt.target_ref),
            ${base}, ${candidate}, min(attempt.policy),
            ${grantId}, ${executionId}, ${items}, unixepoch(), 'pending'
          from ${currentClaims}
          where ${hasAccess(actor)}
          having ${allCurrent} and ${compatible}
          on conflict (team_id, publication_id) do nothing`.compile(db),
        sql`
          update attempt set
            state = 'publishing',
            publication_id = ${publicationId},
            claim_id = null,
            claimed_by_grant_id = null,
            expires_at = null,
            policy = null,
            execution_id = ${executionId}
          where rowid in (
              select attempt.rowid
              from publication, json_each(publication.items_json) as item
              cross join attempt on attempt.team_id = publication.team_id
                and attempt.attempt_id = item.value ->> 'attempt_id'
                and attempt.claim_id = item.value ->> 'claim_id'
              where ${created}
            )
            and ${hasAccess(actor)}`.compile(db),
      ],
      result: sql`case
        when exists (select 1 from publication where ${created}) then (
          select iif(
            publication.items_json = ${items}
              and ${linked} = json_array_length(${items})
              and ${moved} = json_array_length(${items}),
            ${successSql(publicationSql)},
            ${inconsistentSql}
          )
          from publication
          where ${created}
        )
        when exists (
          select 1 from publication
          where publication.team_id = ${teamId} and publication.publication_id = ${publicationId}
        ) then ${failureSql("publication_id_reused")}
        else (
          select case
            when not ${allCurrent} then ${failureSql("claims_not_current")}
            when not ${compatible} then ${failureSql("incompatible_batch")}
            else ${inconsistentSql}
          end
          from ${currentClaims}
        )
      end`,
    };
  });
}
