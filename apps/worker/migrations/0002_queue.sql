-- Queue schema. Every key and relation starts with team_id, so a row of one team can
-- never point at another. Times are UTC seconds taken from D1.
create table "publication" (
  "team_id" text not null,
  "publication_id" text not null,
  "repo" text not null,
  "target_ref" text not null,
  "base_sha" text not null,
  "candidate_sha" text not null,
  "policy" text not null check ("policy" in ('squash', 'preserve')),
  "started_by_grant_id" text not null,
  -- Last execution that wrote this row. Statements of one batch use it as evidence.
  "execution_id" text not null,
  -- Ordered [{"attempt_id", "claim_id"}] of the candidate. It never changes.
  "items_json" text not null check (
    json_type("items_json") = 'array' and json_array_length("items_json") between 1 and 100
  ),
  "started_at" integer not null,
  "outcome" text not null check ("outcome" in ('pending', 'accepted', 'rejected')),
  "finished_at" integer,
  "finished_by_grant_id" text,
  "evidence" text,
  primary key ("team_id", "publication_id"),
  check ("base_sha" <> "candidate_sha" and length("base_sha") = length("candidate_sha")),
  check (("outcome" = 'pending') = ("finished_at" is null)),
  check (("outcome" = 'pending') = ("finished_by_grant_id" is null)),
  check (
    case "outcome"
      when 'pending' then "evidence" is null
      when 'accepted' then "evidence" is not null and "evidence" in ('push_accepted', 'ancestor')
      else "evidence" is not null and "evidence" in ('push_rejected', 'base_advanced')
    end
  )
) strict;

-- The daily purge finds the oldest closed publications without walking all of them.
create index "publication_finished_at_idx" on "publication" ("finished_at")
  where "finished_at" is not null;

create table "attempt" (
  "team_id" text not null,
  "attempt_id" text not null,
  "implementation_id" text not null,
  "attempt_number" integer not null check ("attempt_number" >= 1),
  "author_id" text not null,
  "repo" text not null,
  "source_ref" text not null,
  "source_sha" text not null,
  "target_ref" text not null,
  "first_queued_at" integer not null,
  "queued_at" integer not null,
  "retry_of" text,
  "state" text not null check (
    "state" in ('queued', 'claimed', 'conflict', 'cancelled', 'publishing', 'integrated')
  ),
  "reason" text check ("reason" in ('merge_conflict', 'missing_commit')),
  "claim_id" text,
  "claimed_by_grant_id" text,
  "expires_at" integer,
  "policy" text check ("policy" in ('squash', 'preserve')),
  "publication_id" text,
  "ended_at" integer,
  -- Last execution that wrote this row. Statements of one batch use it as evidence.
  "execution_id" text not null,
  primary key ("team_id", "attempt_id"),
  foreign key ("team_id", "retry_of") references "attempt" ("team_id", "attempt_id"),
  foreign key ("team_id", "publication_id") references "publication" ("team_id", "publication_id"),
  check (("retry_of" is null) = ("attempt_number" = 1)),
  check (("state" = 'claimed') = ("claim_id" is not null)),
  check (("state" = 'claimed') = ("claimed_by_grant_id" is not null)),
  check (("state" = 'claimed') = ("expires_at" is not null)),
  check (("state" = 'claimed') = ("policy" is not null)),
  check (("state" in ('publishing', 'integrated')) = ("publication_id" is not null)),
  check (("state" = 'conflict') = ("reason" is not null)),
  check (("state" in ('conflict', 'cancelled', 'integrated')) = ("ended_at" is not null))
) strict;

-- A version is unique while it is active or integrated.
create unique index "attempt_version_uidx"
  on "attempt" ("team_id", "repo", "target_ref", "source_sha")
  where "state" in ('queued', 'claimed', 'publishing', 'integrated');

create unique index "attempt_active_implementation_uidx"
  on "attempt" ("team_id", "implementation_id")
  where "state" in ('queued', 'claimed', 'publishing');

create unique index "attempt_implementation_number_uidx"
  on "attempt" ("team_id", "implementation_id", "attempt_number");

-- A conflict has at most one successor.
create unique index "attempt_retry_of_uidx" on "attempt" ("team_id", "retry_of")
  where "retry_of" is not null;

-- Listing order: corrections first, then the oldest implementation. The available attempts
-- have their own indexes, so polling the queue does not walk the history of the team.
create index "attempt_team_order_idx"
  on "attempt" ("team_id", ("retry_of" is null), "first_queued_at", "attempt_id")
  where "state" in ('queued', 'claimed');

create index "attempt_target_order_idx"
  on "attempt" ("team_id", "repo", "target_ref", ("retry_of" is null), "first_queued_at", "attempt_id")
  where "state" in ('queued', 'claimed');

create index "attempt_team_state_idx"
  on "attempt" ("team_id", "state", ("retry_of" is null), "first_queued_at", "attempt_id");

create index "attempt_publication_idx" on "attempt" ("team_id", "publication_id")
  where "publication_id" is not null;

create index "attempt_ended_at_idx" on "attempt" ("ended_at") where "ended_at" is not null;

-- The stable result of a write. An execution that finds an inconsistent state stores a
-- value that is not a result, breaks this check and reverts its whole batch.
create table "receipt" (
  "team_id" text not null,
  "grant_id" text not null,
  "operation" text not null,
  "idempotency_key" text not null,
  "input_hash" text not null,
  "result_json" text not null check (
    json_valid("result_json") and coalesce(json_type("result_json", '$.ok') in ('true', 'false'), 0)
  ),
  "created_at" integer not null,
  "expires_at" integer not null,
  primary key ("team_id", "grant_id", "operation", "idempotency_key"),
  check ("expires_at" > "created_at")
) strict;

create index "receipt_expires_at_idx" on "receipt" ("expires_at");
