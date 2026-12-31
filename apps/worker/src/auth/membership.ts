import { createDb } from "../db/client";

/** Whether a team has a member, by the ID of the membership or of its user. */
export async function hasMember(
  database: D1Database,
  teamId: string,
  member: { id: string } | { user_id: string },
) {
  const row = await createDb(database)
    .selectFrom("member")
    .select("id")
    .where("organization_id", "=", teamId)
    .where((expression) => expression.and(member))
    .executeTakeFirst();
  return row !== undefined;
}
