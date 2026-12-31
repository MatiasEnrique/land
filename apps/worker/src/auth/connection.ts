import { sql } from "kysely";
import { createDb, runBatch } from "../db/client";

/** Start a connection for a member of the team. Return null when the user is not a member. */
export async function openConnection(
  database: D1Database,
  { userId, teamId, clientId }: { userId: string; teamId: string; clientId: string },
) {
  const connection = await createDb(database)
    .insertInto("connection")
    .columns(["connection_id", "team_id", "user_id", "membership_id", "client_id"])
    .expression((expression) =>
      expression
        .selectFrom("member")
        .select([
          sql<string>`${crypto.randomUUID()}`.as("connection_id"),
          "organization_id",
          "user_id",
          "id",
          sql<string>`${clientId}`.as("client_id"),
        ])
        .where("organization_id", "=", teamId)
        .where("user_id", "=", userId),
    )
    .returning("connection_id")
    .executeTakeFirst();
  return connection?.connection_id ?? null;
}

/**
 * Check a connection before its client receives a token, and activate it the first time.
 * A revoked connection or a lost membership cannot redeem a code or refresh.
 */
export async function activateConnection(database: D1Database, connectionId: string) {
  const connection = await createDb(database)
    .updateTable("connection")
    .set({ authorized_at: sql<number>`coalesce(authorized_at, unixepoch())` })
    .where("connection_id", "=", connectionId)
    .where("revoked_at", "is", null)
    .where((expression) =>
      expression.exists(
        expression
          .selectFrom("member")
          .select("member.id")
          .whereRef("member.id", "=", "connection.membership_id")
          .whereRef("member.organization_id", "=", "connection.team_id")
          .whereRef("member.user_id", "=", "connection.user_id"),
      ),
    )
    .returning("connection_id")
    .executeTakeFirst();
  return connection !== undefined;
}

/** The connections of a user that still work, newest first. */
export async function listConnections(database: D1Database, userId: string) {
  return createDb(database)
    .selectFrom("connection")
    .innerJoin("member", (join) =>
      join
        .onRef("member.id", "=", "connection.membership_id")
        .onRef("member.organization_id", "=", "connection.team_id")
        .onRef("member.user_id", "=", "connection.user_id"),
    )
    .innerJoin("organization", "organization.id", "connection.team_id")
    .leftJoin("oauth_client", "oauth_client.client_id", "connection.client_id")
    .select([
      "connection.connection_id as id",
      "oauth_client.name as client_name",
      "organization.name as team_name",
      sql<string>`strftime('%Y-%m-%dT%H:%M:%SZ', connection.authorized_at, 'unixepoch')`.as(
        "created_at",
      ),
    ])
    .where("connection.user_id", "=", userId)
    .where("connection.authorized_at", "is not", null)
    .where("connection.revoked_at", "is", null)
    .orderBy("connection.authorized_at", "desc")
    .orderBy("connection.connection_id")
    .execute();
}

/** End one connection of the user and its refresh tokens. Other connections keep working. */
export async function revokeConnection(database: D1Database, userId: string, connectionId: string) {
  const db = createDb(database);
  const [revoked] = await runBatch(database, [
    db
      .updateTable("connection")
      .set({ revoked_at: sql<number>`unixepoch()` })
      .where("connection_id", "=", connectionId)
      .where("user_id", "=", userId)
      .where("authorized_at", "is not", null)
      .where("revoked_at", "is", null)
      .compile(),
    sql`
      delete from oauth_refresh_token where reference_id = ${connectionId} and user_id = ${userId}
    `.compile(db),
    sql`
      delete from oauth_consent where reference_id = ${connectionId} and user_id = ${userId}
    `.compile(db),
  ]);
  return revoked !== undefined && revoked.meta.changes > 0;
}
