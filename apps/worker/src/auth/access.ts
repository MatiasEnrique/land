import { sql } from "kysely";
import type { SqlBool } from "kysely";
import type { Actor } from "./actor";

/**
 * True while the connection is authorized and the membership that granted it still exists.
 * Use it in the statement that reads or changes the queue. A member who leaves and comes
 * back gets another membership, so the old connection stays without access.
 */
export function hasAccess({ userId, teamId, membershipId, grantId }: Actor) {
  return sql<SqlBool>`exists (
    select 1
    from connection
    join member on member.id = connection.membership_id
      and member.organization_id = connection.team_id
      and member.user_id = connection.user_id
    where connection.connection_id = ${grantId}
      and connection.team_id = ${teamId}
      and connection.user_id = ${userId}
      and connection.membership_id = ${membershipId}
      and connection.authorized_at is not null
      and connection.revoked_at is null
  )`;
}

/**
 * True while the user administers the team. Use it in the statement that changes a setting of
 * the team.
 */
export function administersTeam(userId: string, teamId: string) {
  return sql<SqlBool>`exists (
    select 1
    from member
    where member.organization_id = ${teamId}
      and member.user_id = ${userId}
      and member.role in ('owner', 'admin')
  )`;
}
