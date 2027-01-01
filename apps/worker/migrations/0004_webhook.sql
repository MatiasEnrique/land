-- Where Land calls when someone queues a change. Each team has at most one.
create table "webhook" (
  "team_id" text not null primary key references "organization" ("id") on delete cascade,
  -- Whoever knows it can call it, like a password. Land only shows its host.
  "url" text not null
) strict;
