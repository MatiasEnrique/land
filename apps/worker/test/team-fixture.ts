import { env } from "cloudflare:workers";
import type { Actor } from "../src/auth/actor";
import type { Policy } from "../src/db/schema";

const now = () => new Date().toISOString();

/** Insert a team in D1. */
export async function createTeam(policy: Policy = "squash") {
  const teamId = crypto.randomUUID();
  await env.DB.prepare(
    "insert into organization (id, name, slug, created_at, policy) values (?, ?, ?, ?, ?)",
  )
    .bind(teamId, "Equipo", teamId, now(), policy)
    .run();
  return teamId;
}

/** Add a new user to the team with an authorized connection. */
export async function joinTeam(teamId: string): Promise<Actor> {
  const userId = crypto.randomUUID();
  const membershipId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      `insert into user (id, name, email, email_verified, created_at, updated_at)
       values (?, '', ?, 1, ?, ?)`,
    ).bind(userId, `${userId}@land.test`, now(), now()),
    env.DB.prepare(
      `insert into member (id, organization_id, user_id, role, created_at)
       values (?, ?, ?, 'member', ?)`,
    ).bind(membershipId, teamId, userId, now()),
  ]);
  return connect({ userId, teamId, membershipId });
}

/** Authorize another connection for the same membership. */
export async function connect({
  userId,
  teamId,
  membershipId,
}: Omit<Actor, "grantId">): Promise<Actor> {
  const grantId = crypto.randomUUID();
  await env.DB.prepare(
    `insert into connection
       (connection_id, team_id, user_id, membership_id, client_id, authorized_at)
     values (?, ?, ?, ?, 'test-client', unixepoch())`,
  )
    .bind(grantId, teamId, userId, membershipId)
    .run();
  return { userId, teamId, membershipId, grantId };
}

export async function removeMember({ membershipId }: Actor) {
  await env.DB.prepare("delete from member where id = ?").bind(membershipId).run();
}

export async function revokeConnection({ grantId }: Actor) {
  await env.DB.prepare("update connection set revoked_at = unixepoch() where connection_id = ?")
    .bind(grantId)
    .run();
}

export async function setRole({ membershipId }: Actor, role: string) {
  await env.DB.prepare("update member set role = ? where id = ?").bind(role, membershipId).run();
}

/** Add a user who administers the team, like the one behind a reviewer. */
export async function joinAsAdmin(teamId: string) {
  const actor = await joinTeam(teamId);
  await setRole(actor, "admin");
  return actor;
}

/** Send the next changes of a member to the review queue. */
export async function reviewChangesOf({ teamId, userId }: Actor) {
  await env.DB.prepare("insert into reviewed_member (team_id, user_id) values (?, ?)")
    .bind(teamId, userId)
    .run();
}
