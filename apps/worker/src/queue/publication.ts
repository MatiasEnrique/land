import { sql } from "kysely";
import type { PublicationOutcome } from "../db/schema";
import { timeSql } from "./result";

export interface Publication {
  publication_id: string;
  base_sha: string;
  candidate_sha: string;
  attempt_ids: Array<string>;
  outcome: PublicationOutcome;
  started_at: string;
}

/** A row of `publication` as clients see it. It keeps the order of the candidate. */
export const publicationSql = sql`json_object(
  'publication_id', publication.publication_id,
  'base_sha', publication.base_sha,
  'candidate_sha', publication.candidate_sha,
  'attempt_ids', (
    select json_group_array(item.value ->> 'attempt_id' order by item.key)
    from json_each(publication.items_json) as item
  ),
  'outcome', publication.outcome,
  'started_at', ${timeSql(sql`publication.started_at`)}
)`;
