import { resolveActor } from "./auth/actor";
import { decideAuthorization, readAuthorization, resumeAuthorization } from "./auth/authorization";
import { createIdentity, mcpResource } from "./auth/better-auth";
import type { Identity } from "./auth/better-auth";
import { listConnections, revokeConnection } from "./auth/connection";
import { openInvitation, readInvitation } from "./auth/invitation";
import { createMailer } from "./auth/mail";
import type { Mail } from "./auth/mail";
import { handleProviderRoute, isProviderRoute } from "./auth/provider-routes";
import { purgeIdentity } from "./auth/purge";
import { listReviewedMembers, requireReview, skipReview } from "./auth/reviewed-members";
import { checkDatabase } from "./db/client";
import { consume } from "./db/rate-limit";
import type { Queue } from "./db/schema";
import { errorResponse, protect, readBody, withBody } from "./http";
import { createMcp } from "./mcp";
import type { QueuedChange } from "./mcp";
import { purgeHistory } from "./queue/purge";
import { callWebhook } from "./webhook/call";
import { findWebhook, readWebhook, removeWebhook, saveWebhook } from "./webhook/settings";

const MCP_REQUESTS = { name: "mcp", limit: 300, window: 60 };
const AUTHORIZATIONS = { name: "authorization", limit: 10, window: 60 };
const WEBHOOK_CHANGES = { name: "webhook-change", limit: 10, window: 60 };
const WEBHOOK_CALLS = { name: "webhook-call", limit: 30, window: 60 };
const PURGE_ROWS = 500;
const PURGE_ROUNDS = 40;
const WEBHOOK_PATH = /^\/api\/teams\/([A-Za-z0-9_-]{1,64})\/webhooks\/(review|merge)$/;
const REVIEWED_MEMBERS_PATH = /^\/api\/teams\/([A-Za-z0-9_-]{1,64})\/reviewed-members$/;
const REVIEWED_MEMBER_PATH =
  /^\/api\/teams\/([A-Za-z0-9_-]{1,64})\/reviewed-members\/([A-Za-z0-9_-]{1,64})$/;

interface Context {
  request: Request;
  url: URL;
  database: D1Database;
  origin: string;
  secret: string;
  identity: Identity;
  requestId: string;
  /** Keep the Worker alive for work that the answer does not need. */
  waitUntil: (work: Promise<unknown>) => void;
}

interface Route {
  method: string;
  path: RegExp;
  /** Name in the logs. The real path can carry identifiers. */
  operation: string;
  /** It receives what the groups of `path` matched. */
  respond: (context: Context, id: string, detail: string) => Promise<Response>;
}

const routes: Array<Route> = [
  {
    method: "GET",
    path: /^\/\.well-known\/oauth-(protected-resource(\/mcp)?|authorization-server\/api\/auth)$/,
    operation: "discovery",
    respond: ({ request, identity }) => identity.handle(request),
  },
  {
    method: "GET",
    path: /^\/api\/authorization$/,
    operation: "read_authorization",
    respond: (context) =>
      withUser(context, () =>
        readAuthorization(context.database, context.identity, context.url.search.slice(1)),
      ),
  },
  {
    method: "POST",
    path: /^\/api\/authorization$/,
    operation: "decide_authorization",
    respond: (context) =>
      withUser(context, async ({ userId }) => {
        const wait = await consume(context.database, context.secret, AUTHORIZATIONS, userId);
        if (wait !== null) {
          return errorResponse("rate_limited", { "Retry-After": String(wait) });
        }
        const body = await readBody(context.request);
        if (body === null) {
          return errorResponse("too_large");
        }
        const { headers } = context.request;
        return decideAuthorization(context.database, context.identity, { headers, userId, body });
      }),
  },
  {
    method: "GET",
    path: /^\/api\/authorization\/([0-9a-f-]{36})$/,
    operation: "resume_authorization",
    respond: ({ database, origin }, id) => resumeAuthorization(database, origin, id),
  },
  {
    method: "GET",
    path: /^\/api\/invitations\/([^/]+)$/,
    operation: "open_invitation",
    respond: ({ origin }, id) => Promise.resolve(openInvitation(origin, id)),
  },
  {
    method: "GET",
    path: /^\/api\/invitation$/,
    operation: "read_invitation",
    respond: (context) =>
      withUser(context, ({ email }) =>
        readInvitation(context.database, email, context.request.headers.get("Cookie")),
      ),
  },
  {
    method: "GET",
    path: /^\/api\/connections$/,
    operation: "list_connections",
    respond: (context) =>
      withUser(context, async ({ userId }) =>
        Response.json({ items: await listConnections(context.database, userId) }),
      ),
  },
  {
    method: "DELETE",
    path: /^\/api\/connections\/([^/]+)$/,
    operation: "revoke_connection",
    respond: (context, id) =>
      withUser(context, async ({ userId }) =>
        (await revokeConnection(context.database, userId, id))
          ? new Response(null, { status: 204 })
          : errorResponse("not_found"),
      ),
  },
  {
    method: "GET",
    path: WEBHOOK_PATH,
    operation: "read_webhook",
    respond: (context, teamId, queue) =>
      withUser(context, ({ userId }) =>
        readWebhook(context.database, { userId, teamId }, asQueue(queue)),
      ),
  },
  {
    method: "PUT",
    path: WEBHOOK_PATH,
    operation: "save_webhook",
    respond: (context, teamId, queue) =>
      withUser(context, async ({ userId }) => {
        const { database, secret, origin } = context;
        const wait = await consume(database, secret, WEBHOOK_CHANGES, userId);
        if (wait !== null) {
          return errorResponse("rate_limited", { "Retry-After": String(wait) });
        }
        const body = await readBody(context.request);
        return body === null
          ? errorResponse("too_large")
          : saveWebhook(database, { userId, teamId }, asQueue(queue), { body, origin });
      }),
  },
  {
    method: "DELETE",
    path: WEBHOOK_PATH,
    operation: "remove_webhook",
    respond: (context, teamId, queue) =>
      withUser(context, ({ userId }) =>
        removeWebhook(context.database, { userId, teamId }, asQueue(queue)),
      ),
  },
  {
    method: "GET",
    path: REVIEWED_MEMBERS_PATH,
    operation: "list_reviewed_members",
    respond: (context, teamId) =>
      withUser(context, ({ userId }) => listReviewedMembers(context.database, { userId, teamId })),
  },
  {
    method: "PUT",
    path: REVIEWED_MEMBER_PATH,
    operation: "require_review",
    respond: (context, teamId, memberId) =>
      withUser(context, ({ userId }) =>
        requireReview(context.database, { userId, teamId }, memberId),
      ),
  },
  {
    method: "DELETE",
    path: REVIEWED_MEMBER_PATH,
    operation: "skip_review",
    respond: (context, teamId, memberId) =>
      withUser(context, ({ userId }) => skipReview(context.database, { userId, teamId }, memberId)),
  },
];

export default {
  async fetch(request, env, execution) {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return protect(Response.json({ status: "ok" }));
    }
    const startedAt = Date.now();
    const requestId = crypto.randomUUID();
    const { operation, respond } = findRoute(request, url);
    let response: Response;
    try {
      response = await guard(
        { request, url, requestId, waitUntil: (work) => execution.waitUntil(work) },
        env,
        respond,
      );
    } catch (error) {
      log({ operation: "worker", result: describeFailure(error), requestId });
      response = errorResponse("temporarily_unavailable");
    }
    log({ operation, result: response.status, duration_ms: Date.now() - startedAt, requestId });
    return protect(response);
  },

  async scheduled(_controller, env) {
    const purges = [
      await runPurge("purge_identity", () => purgeIdentity(env.DB, PURGE_ROWS)),
      await runPurge("purge_history", async () => {
        let rows = 0;
        for (const count of Object.values(await purgeHistory(env.DB, PURGE_ROWS))) {
          rows += count;
        }
        return rows;
      }),
    ];
    if (purges.includes(false)) {
      // Cloudflare marks the run as failed. The cause is already in the log of Land.
      throw new Error("The purge did not finish");
    }
  },
} satisfies ExportedHandler<Env>;

/** Repeat a purge until nothing is left or it did enough for one day. */
async function runPurge(operation: string, purge: () => Promise<number>) {
  const startedAt = Date.now();
  let rows = 0;
  let result = "ok";
  try {
    for (let round = 0; round < PURGE_ROUNDS; round += 1) {
      const purged = await purge();
      rows += purged;
      if (purged === 0) {
        break;
      }
    }
  } catch (error) {
    result = describeFailure(error);
  }
  log({ operation, result, duration_ms: Date.now() - startedAt, rows });
  return result === "ok";
}

function findRoute(
  request: Request,
  url: URL,
): Pick<Route, "operation"> & {
  respond: (context: Context) => Promise<Response>;
} {
  if (url.pathname === "/mcp") {
    return { operation: "mcp", respond: answerMcp };
  }
  if (url.pathname.startsWith("/api/auth/")) {
    return {
      operation: isProviderRoute(request.method, url.pathname) ? url.pathname : "unknown",
      respond: ({ database, secret, origin, identity }) =>
        handleProviderRoute(request, {
          database,
          secret,
          resource: mcpResource(origin),
          provider: identity,
        }),
    };
  }
  const matches = routes.filter(({ path }) => path.test(url.pathname));
  const route = matches.find(({ method }) => method === request.method);
  if (route !== undefined) {
    const [, id = "", detail = ""] = route.path.exec(url.pathname) ?? [];
    return { operation: route.operation, respond: (context) => route.respond(context, id, detail) };
  }
  const Allow = matches.map(({ method }) => method).join(", ");
  return {
    operation: "unknown",
    respond: () =>
      Promise.resolve(
        matches.length > 0
          ? errorResponse("method_not_allowed", { Allow })
          : errorResponse("not_found"),
      ),
  };
}

/** Reject foreign hosts and origins, and stay closed while the configuration is incomplete. */
async function guard(
  call: Pick<Context, "request" | "url" | "requestId" | "waitUntil">,
  env: Env,
  respond: (context: Context) => Promise<Response>,
) {
  const { request, url, requestId } = call;
  const origin = env.LAND_ORIGIN;
  const sender = request.headers.get("Origin");
  if (url.origin !== origin || (sender !== null && sender !== origin)) {
    return errorResponse("forbidden");
  }
  const secret = env.BETTER_AUTH_SECRET;
  const sendMail = mailer(env);
  if (secret === undefined || secret.length < 32 || sendMail === null) {
    log({ operation: "configuration", result: "incomplete", requestId });
    return errorResponse("temporarily_unavailable");
  }
  const identity = createIdentity({
    database: env.DB,
    origin,
    secret,
    async sendMail(mail) {
      try {
        await sendMail(mail);
      } catch (error) {
        log({ operation: "mail", result: "failed", requestId });
        throw error;
      }
    },
    onError: (error) => log({ operation: "identity", result: describeFailure(error), requestId }),
  });
  return respond({ ...call, database: env.DB, origin, secret, identity });
}

function mailer({ LAND_ORIGIN, RESEND_API_KEY, MAIL_FROM }: Env) {
  if (RESEND_API_KEY && MAIL_FROM) {
    return createMailer({ apiKey: RESEND_API_KEY, from: MAIL_FROM });
  }
  return new URL(LAND_ORIGIN).hostname === "localhost" ? printMail : null;
}

/** Local installations have no mail provider: show the message in the terminal. */
async function printMail({ to, subject, text }: Mail) {
  console.log(`\n[correo local] Para: ${to}\nAsunto: ${subject}\n\n${text}\n`);
}

async function withUser(
  { request, identity }: Context,
  respond: (user: { userId: string; email: string }) => Promise<Response>,
) {
  if (request.method !== "GET" && request.headers.get("Origin") === null) {
    return errorResponse("forbidden");
  }
  const user = await identity.getUser(request.headers);
  return user === null ? errorResponse("session_required") : respond(user);
}

function answerMcp(context: Context) {
  const { request, database, secret, identity, requestId } = context;
  return identity.authenticate(request, async (claims) => {
    // The counter only needs the signed grant, so both can go to D1 at the same time.
    const [actor, wait] = await Promise.all([
      resolveActor(database, claims),
      consume(database, secret, MCP_REQUESTS, claims.grantId),
    ]);
    if (actor === "revoked") {
      return identity.challenge();
    }
    if (actor === "not_member") {
      return errorResponse("forbidden");
    }
    if (wait !== null) {
      return errorResponse("rate_limited", { "Retry-After": String(wait) });
    }
    const body = await readBody(request);
    if (body === null) {
      return errorResponse("too_large");
    }
    if (isBatch(body)) {
      return errorResponse("invalid_input");
    }
    const mcp = createMcp({
      database,
      actor,
      cursorSecret: secret,
      checkDatabase: () => checkDatabase(database),
      onToolCall: ({ tool, outcome, durationMs, rows }) =>
        log({ operation: tool, result: outcome, duration_ms: durationMs, rows, requestId }),
      onQueued: (change) => context.waitUntil(announce(context, actor.teamId, change)),
    });
    return mcp.fetch(withBody(request, body));
  });
}

/** The path of a webhook only matches these two names. */
function asQueue(name: string): Queue {
  return name === "review" ? "review" : "merge";
}

/**
 * Wake up the agent that waits for a queue. The change is already there, so a failure only means
 * that the agent finds it in its next round.
 */
async function announce(
  { database, secret, requestId }: Context,
  teamId: string,
  change: QueuedChange,
) {
  let result: string;
  try {
    const url = await findWebhook(database, teamId, change.queue);
    if (url === null) {
      return;
    }
    const counter = `${teamId}:${change.queue}`;
    if ((await consume(database, secret, WEBHOOK_CALLS, counter)) !== null) {
      result = "rate_limited";
    } else {
      result = (await callWebhook(url, { event: "queued", ...change })) ? "ok" : "failed";
    }
  } catch (error) {
    result = describeFailure(error);
  }
  log({ operation: "webhook", result, requestId });
}

/** A JSON-RPC batch would run up to 100 calls and count as one request. MCP no longer has them. */
function isBatch(body: ArrayBuffer) {
  return new TextDecoder().decode(body).trimStart().startsWith("[");
}

/** Tell the operator where to look. The message can hold private data, so it never leaves here. */
function describeFailure(error: unknown) {
  return error instanceof Error && error.message.startsWith("D1_") ? "database_failed" : "failed";
}

/** The only fields that Land logs. Never add addresses, queue data, URLs or exceptions. */
function log(event: {
  operation: string;
  result: string | number;
  duration_ms?: number;
  rows?: number;
  requestId?: string;
}) {
  console.log(JSON.stringify(event));
}
