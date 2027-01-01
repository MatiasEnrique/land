import { sql } from "kysely";
import { z } from "zod";
import { administersTeam } from "../auth/access";
import { createDb } from "../db/client";
import { errorResponse, parseJson } from "../http";
import { parseAddress } from "./address";
import { callWebhook } from "./call";

const settings = z.object({ url: z.string() });

interface Administrator {
  userId: string;
  teamId: string;
}

/** The address of a team, for the call itself. Never send it to a client. */
export async function findWebhook(database: D1Database, teamId: string) {
  const row = await createDb(database)
    .selectFrom("webhook")
    .select("url")
    .where("team_id", "=", teamId)
    .executeTakeFirst();
  return row?.url ?? null;
}

/** Show the administration which host Land calls, or null. */
export async function readWebhook(database: D1Database, administrator: Administrator) {
  if (!(await isAdministrator(database, administrator))) {
    return errorResponse("forbidden");
  }
  const url = await findWebhook(database, administrator.teamId);
  return Response.json({ host: url === null ? null : new URL(url).host });
}

/** Call the address and store it if it answers. It replaces the previous one. */
export async function saveWebhook(
  database: D1Database,
  administrator: Administrator,
  { body, origin }: { body: ArrayBuffer; origin: string },
) {
  if (!(await isAdministrator(database, administrator))) {
    return errorResponse("forbidden");
  }
  const url = parseAddress(parseJson(body, settings)?.url ?? "", origin);
  if (url === null) {
    return errorResponse("invalid_input");
  }
  if (!(await callWebhook(url.href, { event: "test" }))) {
    return errorResponse("webhook_failed");
  }
  const { userId, teamId } = administrator;
  // The call takes time. Check again in the write that the person still administers the team.
  const { numAffectedRows } = await sql`
    insert into webhook (team_id, url)
    select ${teamId}, ${url.href} where ${administersTeam(userId, teamId)}
    on conflict (team_id) do update set url = excluded.url
  `.execute(createDb(database));
  return numAffectedRows === 1n ? Response.json({ host: url.host }) : errorResponse("forbidden");
}

/** Stop calling. Removing it twice is not an error. */
export async function removeWebhook(database: D1Database, administrator: Administrator) {
  if (!(await isAdministrator(database, administrator))) {
    return errorResponse("forbidden");
  }
  const { userId, teamId } = administrator;
  await createDb(database)
    .deleteFrom("webhook")
    .where("team_id", "=", teamId)
    .where(administersTeam(userId, teamId))
    .execute();
  return new Response(null, { status: 204 });
}

async function isAdministrator(database: D1Database, { userId, teamId }: Administrator) {
  const row = await createDb(database)
    .selectNoFrom(administersTeam(userId, teamId).as("allowed"))
    .executeTakeFirstOrThrow();
  return Boolean(row.allowed);
}
