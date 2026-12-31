import { z } from "zod";
import { consume } from "../db/rate-limit";
import type { RateLimit } from "../db/rate-limit";
import { errorResponse, parseJson, readBody, readNetwork, withBody } from "../http";
import type { HttpErrorCode } from "../http";
import { pickClientParameters, suspendAuthorization, touchClient } from "./authorization";
import { hasMember } from "./membership";
import { isAllowedRedirectUri } from "./redirect-uri";

const REGISTRATIONS = { name: "registration", limit: 10, window: 60 };
const LINKS_FROM_NETWORK = { name: "link-network", limit: 20, window: 15 * 60 };
const LINKS = { name: "link", limit: 5, window: 15 * 60 };
const INVITATIONS_FROM_USER = { name: "invitation-user", limit: 20, window: 15 * 60 };
// Apart from the links, so that nobody can lock a person out by inviting them.
const INVITATIONS = { name: "invitation", limit: 5, window: 15 * 60 };

const email = z.email().max(254);
const id = z.string().min(1).max(64);
const returnPath = z.enum(["/team", "/invite", "/connect"]);
const failurePath = z.enum(["/sign-in", "/sign-in?next=invite", "/sign-in?next=connect"]);

const signIn = z.object({
  email,
  callbackURL: returnPath.default("/team"),
  oauth_query: z.string().max(8192).optional(),
});
const invite = z.object({ email, organizationId: id });
const removal = z.object({ memberIdOrEmail: id, organizationId: id });
const invitation = z.object({ invitationId: id });

/** Bodies that Land accepts, reduced to the fields and values that its rules allow. */
const bodies: Record<string, z.ZodType> = {
  "/organization/create": z
    .object({ name: z.string().transform(cleanName).pipe(z.string().min(1).max(80)) })
    .transform(({ name }) => ({ name, slug: crypto.randomUUID(), policy: "squash" })),
  "/organization/set-active": z.object({ organizationId: id }),
  "/organization/cancel-invitation": invitation,
  "/organization/accept-invitation": invitation,
  "/organization/reject-invitation": invitation,
  "/organization/update": z.object({
    organizationId: id,
    data: z.object({ policy: z.enum(["squash", "preserve"]) }),
  }),
};

const registration = z.object({
  redirect_uris: z.array(z.string().refine(isAllowedRedirectUri)).min(1).max(10),
  client_name: z.string().optional().catch(undefined),
});

/** Provider routes that are public. The others answer 404 even with an administrator session. */
const routes = new Set([
  "GET /get-session",
  "GET /jwks",
  "GET /magic-link/verify",
  "GET /oauth2/authorize",
  "GET /organization/get-full-organization",
  "GET /organization/list",
  "POST /oauth2/register",
  "POST /oauth2/revoke",
  "POST /oauth2/token",
  "POST /organization/invite-member",
  "POST /organization/remove-member",
  "POST /sign-in/magic-link",
  "POST /sign-out",
  ...Object.keys(bodies).map((path) => `POST ${path}`),
]);

export function isProviderRoute(method: string, pathname: string) {
  return routes.has(`${method} ${pathname.slice("/api/auth".length)}`);
}

interface Provider {
  handle: (request: Request) => Promise<Response>;
  verifyAuthorization: (query: string) => Promise<boolean>;
  getUser: (headers: Headers) => Promise<{ userId: string } | null>;
  managesTeam: (headers: Headers, teamId: string) => Promise<boolean>;
}

interface Context {
  database: D1Database;
  secret: string;
  resource: string;
  provider: Provider;
}

/** Apply the rules of Land to a request for the provider, mounted at `/api/auth`. */
export async function handleProviderRoute(request: Request, context: Context) {
  const url = new URL(request.url);
  if (!isProviderRoute(request.method, url.pathname)) {
    return errorResponse("not_found");
  }
  const path = url.pathname.slice("/api/auth".length);
  if (path === "/oauth2/register") {
    return register(request, context);
  }
  if (path.startsWith("/oauth2/")) {
    return forwardOauth(request, url, context);
  }
  if (path === "/magic-link/verify") {
    return isLocalReturn(url.searchParams)
      ? publicErrors(await context.provider.handle(request))
      : errorResponse("invalid_input");
  }
  if (path === "/organization/get-full-organization") {
    return readTeam(request, url, context);
  }
  if (request.method === "GET") {
    return publicErrors(await context.provider.handle(request));
  }

  // Every browser sends it. Without it nothing proves that the page of Land made the request.
  if (request.headers.get("Origin") === null) {
    return errorResponse("forbidden");
  }
  const raw = await readBody(request);
  if (raw === null) {
    return errorResponse("too_large");
  }
  if (path === "/sign-out") {
    return publicErrors(await forward(request, context, {}));
  }
  if (path === "/sign-in/magic-link") {
    return requestLink(request, context, raw);
  }
  if (path === "/organization/invite-member") {
    return inviteMember(request, context, raw);
  }
  if (path === "/organization/remove-member") {
    return removeMember(request, context, raw);
  }
  const schema = bodies[path];
  const body = schema === undefined ? null : parseJson(raw, schema);
  if (body === null) {
    return errorResponse("invalid_input");
  }
  const response = await forward(request, context, body);
  return path === "/organization/cancel-invitation"
    ? // An invitation of another team looks like one that does not exist.
      publicErrors(response, { MEMBER_NOT_FOUND: "invitation_unavailable" })
    : publicErrors(response);
}

function forward(request: Request, { provider }: Context, body: unknown) {
  const headers = new Headers(request.headers);
  headers.set("Content-Type", "application/json");
  return provider.handle(withBody(request, JSON.stringify(body), headers));
}

/** Register a public client. Land keeps its return addresses and a name to show, nothing else. */
async function register(request: Request, context: Context) {
  const limited = await limitUse(context, REGISTRATIONS, readNetwork(request));
  if (limited !== null) {
    return limited;
  }
  const raw = await readBody(request);
  if (raw === null) {
    return errorResponse("too_large");
  }
  const input = parseJson(raw, registration);
  if (input === null) {
    return Response.json({ error: "invalid_redirect_uri" }, { status: 400 });
  }
  const headers = new Headers(request.headers);
  headers.delete("Cookie");
  headers.delete("Authorization");
  headers.set("Content-Type", "application/json");
  const client = {
    redirect_uris: input.redirect_uris,
    client_name: displayName(input.client_name),
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: "offline_access",
  };
  return oauthErrors(
    await context.provider.handle(withBody(request, JSON.stringify(client), headers)),
  );
}

/** Remove the characters that could disguise the text near a name that somebody else chose. */
function cleanName(name: string) {
  return name.replaceAll(/[\p{C}\p{Zl}\p{Zp}]/gu, "").trim();
}

function displayName(name = "") {
  const clean = Array.from(cleanName(name)).slice(0, 80).join("");
  return clean === "" ? undefined : clean;
}

async function forwardOauth(request: Request, url: URL, context: Context) {
  const { database, provider, resource } = context;
  if (request.method === "GET") {
    const parameters = pickClientParameters(url.searchParams);
    // There is one resource. Bind the authorization to it even if an older client omits it.
    if (!parameters.has("resource")) {
      parameters.set("resource", resource);
    }
    await touchClient(database, parameters.get("client_id") ?? "");
    const authorize = new URL(`${url.pathname}?${parameters}`, url);
    return provider.handle(new Request(authorize, { headers: request.headers }));
  }
  const raw = await readBody(request);
  if (raw === null) {
    return errorResponse("too_large");
  }
  return oauthErrors(await provider.handle(withBody(request, raw)));
}

async function requestLink(request: Request, context: Context, body: ArrayBuffer) {
  const input = parseJson(body, signIn);
  if (input === null) {
    return errorResponse("invalid_input");
  }
  const { oauth_query: query, email: recipient } = input;
  if (query !== undefined && !(await context.provider.verifyAuthorization(query))) {
    return errorResponse("authorization_expired");
  }
  const limited =
    (await limitUse(context, LINKS_FROM_NETWORK, readNetwork(request))) ??
    (await limitUse(context, LINKS, recipient.toLowerCase()));
  if (limited !== null) {
    return limited;
  }
  const { callbackURL } = input;
  const link = {
    email: recipient,
    callbackURL:
      query === undefined ? callbackURL : await suspendAuthorization(context.database, query),
    // An expired link does not lose where the person was going.
    errorCallbackURL:
      callbackURL === "/team" ? "/sign-in" : `/sign-in?next=${callbackURL.slice(1)}`,
  };
  return publicErrors(await forward(request, context, link));
}

/**
 * Show a team to its members. The provider changes the session of whoever asks for a team of
 * others, but not if it does not exist, so check it before.
 */
async function readTeam(request: Request, url: URL, { database, provider }: Context) {
  const user = await provider.getUser(request.headers);
  if (user === null) {
    return errorResponse("session_required");
  }
  const organizationId = url.searchParams.get("organizationId") ?? "";
  if (!(await hasMember(database, organizationId, { user_id: user.userId }))) {
    return errorResponse("forbidden");
  }
  const team = new URL(`${url.pathname}?${new URLSearchParams({ organizationId })}`, url);
  return publicErrors(await provider.handle(new Request(team, { headers: request.headers })));
}

async function inviteMember(request: Request, context: Context, body: ArrayBuffer) {
  const input = parseJson(body, invite);
  if (input === null) {
    return errorResponse("invalid_input");
  }
  return withManager(request, context, input.organizationId, async (userId) => {
    const limited =
      (await limitUse(context, INVITATIONS_FROM_USER, userId)) ??
      (await limitUse(context, INVITATIONS, input.email.toLowerCase()));
    return limited ?? publicErrors(await forward(request, context, { ...input, role: "member" }));
  });
}

/** Respond only to a user that administers the team. */
async function withManager(
  request: Request,
  { provider }: Context,
  teamId: string,
  respond: (userId: string) => Promise<Response>,
) {
  const [user, manages] = await Promise.all([
    provider.getUser(request.headers),
    provider.managesTeam(request.headers, teamId),
  ]);
  if (user === null) {
    return errorResponse("session_required");
  }
  return manages ? respond(user.userId) : errorResponse("forbidden");
}

async function limitUse({ database, secret }: Context, limit: RateLimit, subject: string) {
  const wait = await consume(database, secret, limit, subject);
  return wait === null ? null : errorResponse("rate_limited", { "Retry-After": String(wait) });
}

function isLocalReturn(parameters: URLSearchParams) {
  const target = parameters.get("callbackURL") ?? "";
  return (
    (returnPath.safeParse(target).success ||
      /^\/api\/authorization\/[0-9a-f-]{36}$/.test(target)) &&
    failurePath.safeParse(parameters.get("errorCallbackURL")).success &&
    !parameters.has("newUserCallbackURL")
  );
}

async function removeMember(request: Request, context: Context, body: ArrayBuffer) {
  const input = parseJson(body, removal);
  if (input === null) {
    return errorResponse("invalid_input");
  }
  const { organizationId, memberIdOrEmail } = input;
  return withManager(request, context, organizationId, async () => {
    // The provider looks at the role before the team, and would tell who owns another one.
    if (!(await hasMember(context.database, organizationId, { id: memberIdOrEmail }))) {
      return errorResponse("not_found");
    }
    return publicErrors(await forward(request, context, input), { MEMBER_NOT_FOUND: "not_found" });
  });
}

const providerErrors: Record<string, HttpErrorCode> = {
  EMAIL_VERIFICATION_REQUIRED_BEFORE_ACCEPTING_OR_REJECTING_INVITATION: "invitation_unavailable",
  INVITATION_LIMIT_REACHED: "limit_reached",
  INVITATION_NOT_FOUND: "invitation_unavailable",
  MEMBER_NOT_FOUND: "forbidden",
  ORGANIZATION_MEMBERSHIP_LIMIT_REACHED: "limit_reached",
  ORGANIZATION_NOT_FOUND: "forbidden",
  USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION: "already_member",
  USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION: "forbidden",
  YOU_ARE_NOT_ALLOWED_TO_DELETE_THIS_MEMBER: "forbidden",
  YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION: "invitation_unavailable",
  YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER: "last_owner",
  YOU_HAVE_REACHED_THE_MAXIMUM_NUMBER_OF_ORGANIZATIONS: "limit_reached",
};

const providerError = z.object({ code: z.string() });

/** Replace an error of the provider with one that Land documents. */
async function publicErrors(response: Response, own: Record<string, HttpErrorCode> = {}) {
  if (response.status < 400) {
    return response;
  }
  const code = parseJson(await response.arrayBuffer(), providerError)?.code ?? "";
  return errorResponse(own[code] ?? providerErrors[code] ?? errorForStatus(response.status));
}

function errorForStatus(status: number): HttpErrorCode {
  if (status === 401) {
    return "session_required";
  }
  if (status === 403) {
    return "forbidden";
  }
  return status < 500 ? "invalid_input" : "temporarily_unavailable";
}

/** OAuth clients need the standard errors. Hide only the unexpected ones. */
function oauthErrors(response: Response) {
  return response.status < 500
    ? response
    : Response.json({ error: "temporarily_unavailable" }, { status: 503 });
}
