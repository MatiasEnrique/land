-- A review queue before the merge queue. The attempts of the members listed here wait in it until
-- someone who administers the team approves them. SQLite cannot change a check, so this copies
-- "attempt" in the way that 0003 explains. Every existing attempt is already in the merge queue.
create table "attempt_next" (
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
  -- Where the attempt waits. An approval moves it from "review" to "merge". The default is for
  -- the previous Worker, which only knows the merge queue.
  "queue" text not null default 'merge' check ("queue" in ('review', 'merge')),
  "state" text not null check (
    "state" in ('queued', 'claimed', 'conflict', 'cancelled', 'publishing', 'integrated')
  ),
  "reason" text check (
    "reason" in ('merge_conflict', 'missing_commit', 'checks_failed', 'changes_requested')
  ),
  "claim_id" text,
  "claimed_by_grant_id" text,
  "expires_at" integer,
  "policy" text check ("policy" in ('squash', 'preserve')),
  "publication_id" text,
  "ended_at" integer,
  -- Last execution that wrote this row. Statements of one batch use it as evidence.
  "execution_id" text not null,
  primary key ("team_id", "attempt_id"),
  foreign key ("team_id", "retry_of") references "attempt_next" ("team_id", "attempt_id"),
  foreign key ("team_id", "publication_id") references "publication" ("team_id", "publication_id"),
  check (("retry_of" is null) = ("attempt_number" = 1)),
  check (("state" = 'claimed') = ("claim_id" is not null)),
  check (("state" = 'claimed') = ("claimed_by_grant_id" is not null)),
  check (("state" = 'claimed') = ("expires_at" is not null)),
  check (("state" = 'claimed') = ("policy" is not null)),
  check (("state" in ('publishing', 'integrated')) = ("publication_id" is not null)),
  -- Nothing reaches the target without leaving the review queue first.
  check ("queue" = 'merge' or "state" not in ('publishing', 'integrated')),
  check (("state" = 'conflict') = ("reason" is not null)),
  check (("state" in ('conflict', 'cancelled', 'integrated')) = ("ended_at" is not null))
) strict;

insert into "attempt_next" (
  "team_id", "attempt_id", "implementation_id", "attempt_number", "author_id", "repo",
  "source_ref", "source_sha", "target_ref", "first_queued_at", "queued_at", "retry_of",
  "queue", "state", "reason", "claim_id", "claimed_by_grant_id", "expires_at", "policy",
  "publication_id", "ended_at", "execution_id"
)
select
  "team_id", "attempt_id", "implementation_id", "attempt_number", "author_id", "repo",
  "source_ref", "source_sha", "target_ref", "first_queued_at", "queued_at", "retry_of",
  'merge', "state", "reason", "claim_id", "claimed_by_grant_id", "expires_at", "policy",
  "publication_id", "ended_at", "execution_id"
from "attempt";

drop table "attempt";

alter table "attempt_next" rename to "attempt";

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

-- Listing order in each queue: corrections first, then the oldest implementation. The available
-- attempts have their own indexes, so polling a queue does not walk the history of the team.
create index "attempt_team_order_idx"
  on "attempt" ("team_id", "queue", ("retry_of" is null), "first_queued_at", "attempt_id")
  where "state" in ('queued', 'claimed');

create index "attempt_target_order_idx"
  on "attempt" (
    "team_id", "queue", "repo", "target_ref", ("retry_of" is null), "first_queued_at", "attempt_id"
  )
  where "state" in ('queued', 'claimed');

create index "attempt_team_state_idx"
  on "attempt" ("team_id", "queue", "state", ("retry_of" is null), "first_queued_at", "attempt_id");

create index "attempt_publication_idx" on "attempt" ("team_id", "publication_id")
  where "publication_id" is not null;

create index "attempt_ended_at_idx" on "attempt" ("ended_at") where "ended_at" is not null;

-- A receipt repeats the first result. Those of "submit" now say which queue the attempt entered.
update "receipt" set "result_json" = json_set("result_json", '$.data.queue', 'merge')
where "operation" = 'submit' and "result_json" ->> '$.ok' = 1;

-- Whose changes need a review. The row stays if the person leaves, so coming back to the team
-- does not skip it.
create table "reviewed_member" (
  "team_id" text not null references "organization" ("id") on delete cascade,
  "user_id" text not null references "user" ("id") on delete cascade,
  primary key ("team_id", "user_id")
) strict;

-- Each queue has its own address, because a different agent waits for it.
create table "webhook_next" (
  "team_id" text not null references "organization" ("id") on delete cascade,
  "queue" text not null check ("queue" in ('review', 'merge')),
  -- Whoever knows it can call it, like a password. Land only shows its host.
  "url" text not null,
  primary key ("team_id", "queue")
) strict;

insert into "webhook_next" ("team_id", "queue", "url")
select "team_id", 'merge', "url" from "webhook";

drop table "webhook";

alter table "webhook_next" rename to "webhook";
