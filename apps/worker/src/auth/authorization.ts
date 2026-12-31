import { sql } from "kysely";
import { z } from "zod";
import { createDb } from "../db/client";
import { errorResponse, parseJson } from "../http";
import { openConnection } from "./connection";

const REQUEST_SECONDS = 15 * 60;
/**
 * Parameters that Land accepts from a client. Others either belong to the signature or ask for
 * something that Land does not offer, such as signing in again with `prompt=login`.
 */
const CLIENT_PARAMETERS = new Set([
  "response_type",
  "client_id",
  "redirect_uri",
  "scope",
  "state",
  "code_challenge",
  "code_challenge_method",
  "resource",
]);

const oauthQuery = z.string().min(1).max(8192);
const decision = z.discriminatedUnion("accept", [
  z.object({
    accept: z.literal(true),
    oauth_query: oauthQuery,
    team_id: z.string().min(1),
    /** Whom the page showed as the user. Another tab can have changed the session since then. */
    user_id: z.string().min(1),
  }),
  z.object({ accept: z.literal(false), oauth_query: oauthQuery }),
]);

/** The part of the provider that signs and resolves authorization requests. */
interface Provider {
  verifyAuthorization: (query: string) => Promise<boolean>;
  decideAuthorization: (
    headers: Headers,
    query: string,
    connectionId: string | null,
  ) => Promise<string>;
}

/** Describe a pending authorization with verified data only. */
export async function readAuthorization(database: D1Database, provider: Provider, query: string) {
  if (!(await provider.verifyAuthorization(query))) {
    return errorResponse("authorization_expired");
  }
  const parameters = new URLSearchParams(query);
  const client = await createDb(database)
    .selectFrom("oauth_client")
    .select("name")
    .where("client_id", "=", parameters.get("client_id"))
    .executeTakeFirst();
  if (client === undefined) {
    return errorResponse("authorization_expired");
  }
  return Response.json({ client_name: client.name, redirect_uri: parameters.get("redirect_uri") });
}

/** Accept the authorization for one team, or cancel it. */
export async function decideAuthorization(
  database: D1Database,
  provider: Provider,
  { headers, userId, body }: { headers: Headers; userId: string; body: ArrayBuffer },
) {
  const input = parseJson(body, decision);
  if (input === null) {
    return errorResponse("invalid_input");
  }
  if (input.accept && input.user_id !== userId) {
    return errorResponse("session_changed");
  }
  const query = input.oauth_query;
  const clientId = new URLSearchParams(query).get("client_id");
  if (clientId === null || !(await provider.verifyAuthorization(query))) {
    return errorResponse("authorization_expired");
  }
  let connectionId: string | null = null;
  if (input.accept) {
    const teamId = input.team_id;
    connectionId = await openConnection(database, { userId, teamId, clientId });
    if (connectionId === null) {
      return errorResponse("forbidden");
    }
  }
  return Response.json({ url: await provider.decideAuthorization(headers, query, connectionId) });
}

export function pickClientParameters(parameters: URLSearchParams) {
  return new URLSearchParams([...parameters].filter(([name]) => CLIENT_PARAMETERS.has(name)));
}

/** Note that a client is in use, at most once a day, so that the purge does not delete it. */
export async function touchClient(database: D1Database, clientId: string) {
  await createDb(database)
    .updateTable("oauth_client")
    .set({ updated_at: sql<string>`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')` })
    .where("client_id", "=", clientId)
    .where(
      sql<number>`julianday(coalesce(updated_at, created_at))`,
      "<=",
      sql<number>`julianday('now') - 1`,
    )
    .execute();
}

/** Store an authorization while its user signs in by email. Return the path that resumes it. */
export async function suspendAuthorization(database: D1Database, query: string) {
  const requestId = crypto.randomUUID();
  await createDb(database)
    .insertInto("authorization_request")
    .values({
      request_id: requestId,
      query,
      expires_at: sql<number>`unixepoch() + ${REQUEST_SECONDS}`,
    })
    .execute();
  return `/api/authorization/${requestId}`;
}

/** Start the stored authorization again, now with a session. */
export async function resumeAuthorization(database: D1Database, origin: string, requestId: string) {
  const request = await createDb(database)
    .selectFrom("authorization_request")
    .select("query")
    .where("request_id", "=", requestId)
    .where("expires_at", ">", sql<number>`unixepoch()`)
    .executeTakeFirst();
  const path =
    request === undefined
      ? "/connect?error=authorization_expired"
      : `/api/auth/oauth2/authorize?${request.query}`;
  return new Response(null, { status: 302, headers: { Location: `${origin}${path}` } });
}
