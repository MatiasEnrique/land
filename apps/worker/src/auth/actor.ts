import { sql } from "kysely";
import { createDb } from "../db/client";

/** Who makes a request. The grant identifies one connection of a user and a client. */
export interface Actor {
  userId: string;
  teamId: string;
  membershipId: string;
  grantId: string;
}

/** What a verified access token says about its owner. */
export interface AccessClaims {
  userId: string;
  clientId: string;
  grantId: string;
}

/**
 * Turn the claims of a token into the actor of this request. `revoked` means that the
 * connection ended. `not_member` means that its original membership no longer exists.
 */
export async function resolveActor(
  database: D1Database,
  { userId, clientId, grantId }: AccessClaims,
): Promise<Actor | "revoked" | "not_member"> {
  const connection = await createDb(database)
    .selectFrom("connection")
    .leftJoin("member", (join) =>
      join
        .onRef("member.id", "=", "connection.membership_id")
        .onRef("member.organization_id", "=", "connection.team_id")
        .onRef("member.user_id", "=", "connection.user_id"),
    )
    .select([
      "connection.team_id",
      "connection.membership_id",
      sql<number>`member.id is not null`.as("is_member"),
    ])
    .where("connection.connection_id", "=", grantId)
    .where("connection.user_id", "=", userId)
    .where("connection.client_id", "=", clientId)
    .where("connection.authorized_at", "is not", null)
    .where("connection.revoked_at", "is", null)
    .executeTakeFirst();
  if (connection === undefined) {
    return "revoked";
  }
  if (connection.is_member === 0) {
    return "not_member";
  }
  return { userId, teamId: connection.team_id, membershipId: connection.membership_id, grantId };
}
