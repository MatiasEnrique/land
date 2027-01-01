import { sql } from "kysely";
import { z } from "zod";
import { administersTeam, isAdministrator } from "../auth/access";
import type { Administrator } from "../auth/access";
import { createDb } from "../db/client";
import type { Queue } from "../db/schema";
import { errorResponse, parseJson } from "../http";
import { parseAddress } from "./address";
import { callWebhook } from "./call";

const settings = z.object({ url: z.string() });

/** The address of a queue, for the call itself. Never send it to a client. */
export async function findWebhook(database: D1Database, teamId: string, queue: Queue) {
  const row = await createDb(database)
    .selectFrom("webhook")
    .select("url")
    .where("team_id", "=", teamId)
    .where("queue", "=", queue)
    .executeTakeFirst();
  return row?.url ?? null;
}

/** Show the administration which host Land calls, or null. */
export async function readWebhook(
  database: D1Database,
  administrator: Administrator,
  queue: Queue,
) {
  if (!(await isAdministrator(database, administrator))) {
    return errorResponse("forbidden");
  }
  const url = await findWebhook(database, administrator.teamId, queue);
  return Response.json({ host: url === null ? null : new URL(url).host });
}

/** Call the address and store it if it answers. It replaces the previous one. */
export async function saveWebhook(
  database: D1Database,
  administrator: Administrator,
  queue: Queue,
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
    insert into webhook (team_id, queue, url)
    select ${teamId}, ${queue}, ${url.href} where ${administersTeam(userId, teamId)}
    on conflict (team_id, queue) do update set url = excluded.url
  `.execute(createDb(database));
  return numAffectedRows === 1n ? Response.json({ host: url.host }) : errorResponse("forbidden");
}

/** Stop calling. Removing it twice is not an error. */
export async function removeWebhook(
  database: D1Database,
  administrator: Administrator,
  queue: Queue,
) {
  const { userId, teamId } = administrator;
  const { numDeletedRows } = await createDb(database)
    .deleteFrom("webhook")
    .where("team_id", "=", teamId)
    .where("queue", "=", queue)
    .where(administersTeam(userId, teamId))
    .executeTakeFirstOrThrow();
  const allowed = numDeletedRows > 0n || (await isAdministrator(database, administrator));
  return allowed ? new Response(null, { status: 204 }) : errorResponse("forbidden");
}
