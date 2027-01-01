import { sql } from "kysely";
import { createDb } from "../db/client";
import { errorResponse } from "../http";
import { administersTeam, isAdministrator } from "./access";
import type { Administrator } from "./access";

/** Tell the administration whose changes go through the review queue. */
export async function listReviewedMembers(database: D1Database, administrator: Administrator) {
  if (!(await isAdministrator(database, administrator))) {
    return errorResponse("forbidden");
  }
  const rows = await createDb(database)
    .selectFrom("reviewed_member")
    .select("user_id")
    .where("team_id", "=", administrator.teamId)
    .execute();
  return Response.json({ user_ids: rows.map((row) => row.user_id) });
}

/** Review the next changes of a member. Those already in the merge queue stay there. */
export async function requireReview(
  database: D1Database,
  administrator: Administrator,
  memberId: string,
) {
  const { userId, teamId } = administrator;
  const { numAffectedRows } = await sql`
    insert into reviewed_member (team_id, user_id)
    select member.organization_id, member.user_id
    from member
    where member.organization_id = ${teamId}
      and member.user_id = ${memberId}
      and ${administersTeam(userId, teamId)}
    on conflict (team_id, user_id) do update set user_id = excluded.user_id
  `.execute(createDb(database));
  if (numAffectedRows === 1n) {
    return new Response(null, { status: 204 });
  }
  const allowed = await isAdministrator(database, administrator);
  return errorResponse(allowed ? "not_found" : "forbidden");
}

/** Send the next changes of a member straight to the merge queue. Repeating it is not an error. */
export async function skipReview(
  database: D1Database,
  administrator: Administrator,
  memberId: string,
) {
  const { userId, teamId } = administrator;
  const { numDeletedRows } = await createDb(database)
    .deleteFrom("reviewed_member")
    .where("team_id", "=", teamId)
    .where("user_id", "=", memberId)
    .where(administersTeam(userId, teamId))
    .executeTakeFirstOrThrow();
  const allowed = numDeletedRows > 0n || (await isAdministrator(database, administrator));
  return allowed ? new Response(null, { status: 204 }) : errorResponse("forbidden");
}
