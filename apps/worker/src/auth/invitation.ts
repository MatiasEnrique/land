import { sql } from "kysely";
import { createDb } from "../db/client";
import { errorResponse } from "../http";

const COOKIE = "land_invitation";
const COOKIE_SECONDS = 48 * 60 * 60;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Make room for a new invitation: delete the previous ones of its address and the ones of the team
 * that are closed or expired. The provider lists the first 100 of a team whatever their status.
 */
export async function clearInvitations(database: D1Database, teamId: string, email: string) {
  await createDb(database)
    .deleteFrom("invitation")
    .where("organization_id", "=", teamId)
    .where((expression) =>
      expression.or([
        expression("email", "=", email),
        expression("status", "in", ["accepted", "canceled", "rejected"]),
        expression("expires_at", "<=", new Date().toISOString()),
      ]),
    )
    .execute();
}

/** Cancel an invitation unless its recipient answered first. Return whether it was open. */
export async function cancelInvitation(database: D1Database, invitationId: string) {
  const invitation = await createDb(database)
    .updateTable("invitation")
    .set({ status: "canceled" })
    .where("id", "=", invitationId)
    .where("status", "=", "pending")
    .returning("id")
    .executeTakeFirst();
  return invitation !== undefined;
}

/** Keep the ID of an emailed invitation in a cookie, away from the URL of the page. */
export function openInvitation(origin: string, invitationId: string) {
  const headers = new Headers({ Location: `${origin}/invite` });
  if (ID.test(invitationId)) {
    const secure = origin.startsWith("https:") ? "; Secure" : "";
    headers.set(
      "Set-Cookie",
      `${COOKIE}=${invitationId}; Path=/api/invitation; Max-Age=${COOKIE_SECONDS}; HttpOnly; SameSite=Lax${secure}`,
    );
  }
  return new Response(null, { status: 302, headers });
}

/** Describe the invitation of the cookie to its recipient. */
export async function readInvitation(database: D1Database, email: string, cookies: string | null) {
  const invitationId = cookies
    ?.split(/;\s*/)
    .find((cookie) => cookie.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);
  if (invitationId === undefined) {
    return errorResponse("invitation_unavailable");
  }
  const invitation = await createDb(database)
    .selectFrom("invitation")
    .innerJoin("organization", "organization.id", "invitation.organization_id")
    .select([
      "invitation.id",
      "organization.name as team_name",
      "invitation.email",
      "invitation.expires_at",
    ])
    .where("invitation.id", "=", invitationId)
    .where("invitation.status", "=", "pending")
    .where(sql<string>`lower(invitation.email)`, "=", email.toLowerCase())
    .where("invitation.expires_at", ">", new Date().toISOString())
    .executeTakeFirst();
  return invitation === undefined
    ? errorResponse("invitation_unavailable")
    : Response.json(invitation);
}
