import { sql } from "kysely";
import { hasAccess } from "../auth/access";
import type { Actor } from "../auth/actor";
import { createDb } from "../db/client";
import type { Evidence, PublicationOutcome } from "../db/schema";
import { publicationSql } from "./publication";
import type { Publication } from "./publication";
import { failureSql, inconsistentSql, successSql, write } from "./result";

type DefinitiveOutcome = Exclude<PublicationOutcome, "pending">;

export interface FinishPublishInput {
  idempotency_key: string;
  publication_id: string;
  outcome: DefinitiveOutcome;
  evidence: Evidence;
}

const conclusiveEvidence: Record<DefinitiveOutcome, Array<Evidence>> = {
  accepted: ["push_accepted", "ancestor"],
  rejected: ["push_rejected", "base_advanced"],
};

/**
 * Record what happened to the push of a publication, reported by any connection of the team.
 * The first outcome is final. Repeating it returns the recorded one even with other evidence:
 * whoever recovers a lost response proves by ancestry what the integrator saw accepted.
 */
export async function finishPublish(database: D1Database, actor: Actor, input: FinishPublishInput) {
  const db = createDb(database);
  const { teamId, grantId } = actor;
  const { publication_id: publicationId, outcome, evidence } = input;

  return write<Publication>(database, actor, "finish_publish", input, (executionId) => {
    if (!conclusiveEvidence[outcome].includes(evidence)) {
      return { mutations: [], result: failureSql("insufficient_evidence") };
    }
    // An accepted attempt keeps its link. A rejected one loses it with its place in the batch.
    const linked = sql`(
      select count(*) from attempt
      where attempt.team_id = publication.team_id
        and attempt.publication_id = publication.publication_id
    )`;
    // The join starts from the items, to find each attempt by its key.
    const moved = sql`(
      select count(*) from json_each(publication.items_json) as item
      cross join attempt on attempt.team_id = publication.team_id
        and attempt.attempt_id = item.value ->> 'attempt_id'
        and attempt.execution_id = publication.execution_id
        and attempt.state = iif(publication.outcome = 'accepted', 'integrated', 'queued')
    )`;
    const size = sql`json_array_length(publication.items_json)`;
    return {
      mutations: [
        sql`
          update publication set
            outcome = ${outcome},
            evidence = ${evidence},
            finished_at = unixepoch(),
            finished_by_grant_id = ${grantId},
            execution_id = ${executionId}
          where team_id = ${teamId}
            and publication_id = ${publicationId}
            and outcome = 'pending'
            and ${hasAccess(actor)}`.compile(db),
        sql`
          update attempt set
            state = iif(publication.outcome = 'accepted', 'integrated', 'queued'),
            publication_id = iif(
              publication.outcome = 'accepted', publication.publication_id, null
            ),
            ended_at = iif(publication.outcome = 'accepted', publication.finished_at, null),
            execution_id = ${executionId}
          from publication
          where publication.team_id = ${teamId}
            and publication.publication_id = ${publicationId}
            and publication.execution_id = ${executionId}
            and attempt.team_id = ${teamId}
            and attempt.publication_id = ${publicationId}
            and attempt.state = 'publishing'
            and attempt.attempt_id in (
              select item.value ->> 'attempt_id'
              from publication as candidate, json_each(candidate.items_json) as item
              where candidate.team_id = ${teamId} and candidate.publication_id = ${publicationId}
            )
            and ${hasAccess(actor)}`.compile(db),
      ],
      result: sql`coalesce(
        (
          select case
            when publication.execution_id = ${executionId} then iif(
              ${moved} = ${size}
                and ${linked} = iif(publication.outcome = 'accepted', ${size}, 0),
              ${successSql(publicationSql)},
              ${inconsistentSql}
            )
            when publication.outcome = ${outcome} then ${successSql(publicationSql)}
            when publication.outcome = 'pending' then ${inconsistentSql}
            else ${failureSql("publication_closed")}
          end
          from publication
          where publication.team_id = ${teamId} and publication.publication_id = ${publicationId}
        ),
        ${failureSql("not_found")}
      )`,
    };
  });
}
