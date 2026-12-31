-- Identity schema generated from better-auth 1.7.32 with the plugins configured in
-- src/auth/better-auth.ts. src/auth/better-auth.test.ts checks that both stay in step.

create table "user" (
  "id" text not null primary key,
  "name" text not null,
  "email" text not null unique,
  "email_verified" integer not null,
  "image" text,
  "created_at" date not null,
  "updated_at" date not null
);

create table "session" (
  "id" text not null primary key,
  "expires_at" date not null,
  "token" text not null unique,
  "created_at" date not null,
  "updated_at" date not null,
  "ip_address" text,
  "user_agent" text,
  "user_id" text not null references "user" ("id") on delete cascade,
  "active_organization_id" text
);

create table "account" (
  "id" text not null primary key,
  "account_id" text not null,
  "provider_id" text not null,
  "user_id" text not null references "user" ("id") on delete cascade,
  "access_token" text,
  "refresh_token" text,
  "id_token" text,
  "access_token_expires_at" date,
  "refresh_token_expires_at" date,
  "scope" text,
  "password" text,
  "created_at" date not null,
  "updated_at" date not null
);

create table "verification" (
  "id" text not null primary key,
  "identifier" text not null,
  "value" text not null,
  "expires_at" date not null,
  "created_at" date not null,
  "updated_at" date not null
);

create table "organization" (
  "id" text not null primary key,
  "name" text not null,
  "slug" text not null unique,
  "logo" text,
  "created_at" date not null,
  "metadata" text,
  "policy" text not null check ("policy" in ('squash', 'preserve'))
);

create table "member" (
  "id" text not null primary key,
  "organization_id" text not null references "organization" ("id") on delete cascade,
  "user_id" text not null references "user" ("id") on delete cascade,
  "role" text not null,
  "created_at" date not null
);

create table "invitation" (
  "id" text not null primary key,
  "organization_id" text not null references "organization" ("id") on delete cascade,
  "email" text not null,
  "role" text,
  "status" text not null,
  "expires_at" date not null,
  "created_at" date not null,
  "inviter_id" text not null references "user" ("id") on delete cascade
);

create table "jwks" (
  "id" text not null primary key,
  "public_key" text not null,
  "private_key" text not null,
  "created_at" date not null,
  "expires_at" date,
  "alg" text,
  "crv" text
);

create table "oauth_client" (
  "id" text not null primary key,
  "client_id" text not null unique,
  "client_secret" text,
  "client_discovery_id" text,
  "disabled" integer,
  "skip_consent" integer,
  "enable_end_session" integer,
  "subject_type" text,
  "scopes" text,
  "client_credentials_scopes" text,
  "user_id" text references "user" ("id") on delete cascade,
  "created_at" date,
  "updated_at" date,
  "name" text,
  "uri" text,
  "icon" text,
  "contacts" text,
  "tos" text,
  "policy" text,
  "software_id" text,
  "software_version" text,
  "software_statement" text,
  "redirect_uris" text not null,
  "post_logout_redirect_uris" text,
  "backchannel_logout_uri" text,
  "backchannel_logout_session_required" integer,
  "token_endpoint_auth_method" text,
  "application_type" text,
  "jwks" text,
  "jwks_uri" text,
  "grant_types" text,
  "response_types" text,
  "require_pkce" integer,
  "dpop_bound_access_tokens" integer,
  "reference_id" text,
  "metadata" text
);

create table "oauth_resource" (
  "id" text not null primary key,
  "identifier" text not null unique,
  "name" text not null,
  "access_token_ttl" integer,
  "refresh_token_ttl" integer,
  "signing_algorithm" text,
  "signing_key_id" text,
  "allowed_scopes" text,
  "custom_claims" text,
  "dpop_bound_access_tokens_required" integer,
  "disabled" integer,
  "created_at" date,
  "updated_at" date,
  "policy_version" integer,
  "metadata" text
);

create table "oauth_client_resource" (
  "id" text not null primary key,
  "client_id" text not null references "oauth_client" ("client_id") on delete cascade,
  "resource_id" text not null references "oauth_resource" ("identifier") on delete cascade,
  "metadata" text,
  "created_at" date
);

create table "oauth_refresh_token" (
  "id" text not null primary key,
  "token" text not null unique,
  "client_id" text not null references "oauth_client" ("client_id") on delete cascade,
  "session_id" text references "session" ("id") on delete set null,
  "user_id" text not null references "user" ("id") on delete cascade,
  "reference_id" text,
  "authorization_code_id" text,
  "resources" text,
  "requested_user_info_claims" text,
  "expires_at" date not null,
  "created_at" date not null,
  "revoked" date,
  "rotated_at" date,
  "rotation_replay_response" text,
  "rotation_replay_expires_at" date,
  "auth_time" date,
  "confirmation" text,
  "scopes" text not null
);

create table "oauth_access_token" (
  "id" text not null primary key,
  "token" text not null unique,
  "client_id" text not null references "oauth_client" ("client_id") on delete cascade,
  "session_id" text references "session" ("id") on delete set null,
  "user_id" text references "user" ("id") on delete cascade,
  "reference_id" text,
  "authorization_code_id" text,
  "resources" text,
  "requested_user_info_claims" text,
  "refresh_id" text references "oauth_refresh_token" ("id") on delete cascade,
  "expires_at" date not null,
  "created_at" date not null,
  "revoked" date,
  "confirmation" text,
  "scopes" text not null
);

create table "oauth_consent" (
  "id" text not null primary key,
  "client_id" text not null references "oauth_client" ("client_id") on delete cascade,
  "user_id" text references "user" ("id") on delete cascade,
  "reference_id" text,
  "resources" text,
  "requested_user_info_claims" text,
  "scopes" text not null,
  "created_at" date not null,
  "updated_at" date not null
);

create table "oauth_client_assertion" (
  "id" text not null primary key,
  "expires_at" date not null
);

create index "session_user_id_idx" on "session" ("user_id");

create index "account_user_id_idx" on "account" ("user_id");

create index "verification_identifier_idx" on "verification" ("identifier");

create index "member_organization_id_idx" on "member" ("organization_id");

create index "member_user_id_idx" on "member" ("user_id");

create index "invitation_organization_id_idx" on "invitation" ("organization_id");

create index "invitation_email_idx" on "invitation" ("email");

create index "oauth_client_user_id_idx" on "oauth_client" ("user_id");

create index "oauth_client_resource_client_id_idx" on "oauth_client_resource" ("client_id");

create index "oauth_client_resource_resource_id_idx" on "oauth_client_resource" ("resource_id");

create index "oauth_refresh_token_client_id_idx" on "oauth_refresh_token" ("client_id");

create index "oauth_refresh_token_session_id_idx" on "oauth_refresh_token" ("session_id");

create index "oauth_refresh_token_user_id_idx" on "oauth_refresh_token" ("user_id");

create index "oauth_refresh_token_authorization_code_id_idx" on "oauth_refresh_token" ("authorization_code_id");

create index "oauth_access_token_client_id_idx" on "oauth_access_token" ("client_id");

create index "oauth_access_token_session_id_idx" on "oauth_access_token" ("session_id");

create index "oauth_access_token_user_id_idx" on "oauth_access_token" ("user_id");

create index "oauth_access_token_authorization_code_id_idx" on "oauth_access_token" ("authorization_code_id");

create index "oauth_access_token_refresh_id_idx" on "oauth_access_token" ("refresh_id");

create index "oauth_consent_client_id_idx" on "oauth_consent" ("client_id");

create index "oauth_consent_user_id_idx" on "oauth_consent" ("user_id");

create unique index "oauth_client_resource_client_id_resource_id_uidx" on "oauth_client_resource" ("client_id", "resource_id");

-- Land additions. A membership is unique, so accepting an invitation twice keeps one row.
create unique index "member_organization_id_user_id_uidx" on "member" ("organization_id", "user_id");

-- Inviting the same address twice replaces the previous invitation.
create unique index "invitation_pending_uidx" on "invitation" ("organization_id", "email")
  where "status" = 'pending';

-- One row per OAuth authorization. It ties the tokens of a client to one team and to the
-- membership that granted them. There are no foreign keys: the queue keeps the history.
create table "connection" (
  "connection_id" text not null primary key,
  "team_id" text not null,
  "user_id" text not null,
  "membership_id" text not null,
  "client_id" text not null,
  "created_at" integer not null default (unixepoch()),
  -- Set when the client redeems its code. Until then the connection grants nothing.
  "authorized_at" integer,
  "revoked_at" integer
) strict;

create index "connection_user_id_idx" on "connection" ("user_id");

create index "connection_membership_id_idx" on "connection" ("membership_id");

create index "connection_client_id_idx" on "connection" ("client_id");

create index "oauth_refresh_token_reference_id_idx" on "oauth_refresh_token" ("reference_id");

-- A connection lasts while its client can refresh it. The provider revokes the refresh token
-- when the client asks for it, and deletes it when it or its code is used twice. Rotating it
-- also revokes it, but sets "rotated_at". If the provider fails before storing the next token,
-- the connection ends with its last row. Ending it in the same write leaves no moment in which
-- the access token still works.
create trigger "connection_token_revoked" after update of "revoked" on "oauth_refresh_token"
when new."revoked" is not null and new."rotated_at" is null
begin
  update "connection" set "revoked_at" = unixepoch()
  where "connection_id" = new."reference_id" and "revoked_at" is null;
  delete from "oauth_refresh_token" where "reference_id" = new."reference_id";
end;

create trigger "connection_token_deleted" after delete on "oauth_refresh_token"
when old."revoked" is null or not exists (
  select 1 from "oauth_refresh_token" where "reference_id" = old."reference_id"
)
begin
  update "connection" set "revoked_at" = unixepoch()
  where "connection_id" = old."reference_id" and "revoked_at" is null;
end;

-- Whoever leaves a team needs a new invitation to come back. One that was sent while they were
-- joining can still be open.
create trigger "member_deleted" after delete on "member"
begin
  delete from "invitation"
  where "organization_id" = old."organization_id" and "status" = 'pending'
    and "email" = (select "email" from "user" where "id" = old."user_id");
end;

-- An authorization that waits for its user to sign in by email.
create table "authorization_request" (
  "request_id" text not null primary key,
  "query" text not null,
  "expires_at" integer not null
) strict;

create index "authorization_request_expires_at_idx" on "authorization_request" ("expires_at");

-- Shared counters. Keys are keyed digests, never addresses or emails. Every request writes
-- one row here, so the table has no index to keep up to date. The daily purge scans it.
create table "rate_limit" (
  "key" text not null primary key,
  "count" integer not null,
  "resets_at" integer not null
) strict;
