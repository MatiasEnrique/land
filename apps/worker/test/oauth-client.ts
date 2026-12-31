import { exports } from "cloudflare:workers";
import { ORIGIN } from "./browser";
import type { Browser } from "./browser";

const CALLBACK = "http://localhost:43210/callback";
const RESOURCE = `${ORIGIN}/mcp`;

export interface Tokens {
  access_token: string;
  refresh_token: string;
}

/** Send a request the way a terminal client does, without cookies or Origin. */
export function send(path: string, init?: RequestInit) {
  return exports.default.fetch(new URL(path, ORIGIN), { ...init, redirect: "manual" });
}

/** Register a client. Each call comes from its own address, because registrations are limited. */
export function register(metadata: object = {}, address: string = crypto.randomUUID()) {
  return send("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": address },
    body: JSON.stringify({ client_name: "Cliente", redirect_uris: [CALLBACK], ...metadata }),
  });
}

/** A public client with PKCE that already registered itself. */
export async function createClient(name = "Cliente") {
  const response = await register({ client_name: name });
  const { client_id: clientId } = await response.json<{ client_id: string }>();

  function token(parameters: Record<string, string>) {
    return send("/api/auth/oauth2/token", {
      method: "POST",
      body: new URLSearchParams({ client_id: clientId, ...parameters }),
    });
  }

  return {
    clientId,
    token,

    /** Build an authorization request with a new state and verifier. */
    async start(overrides: Record<string, string> = {}) {
      const verifier = `${crypto.randomUUID()}${crypto.randomUUID()}`;
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
      const parameters = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: CALLBACK,
        state: crypto.randomUUID(),
        code_challenge: btoa(String.fromCharCode(...new Uint8Array(digest)))
          .replaceAll("+", "-")
          .replaceAll("/", "_")
          .replaceAll("=", ""),
        code_challenge_method: "S256",
        resource: RESOURCE,
        ...overrides,
      });
      return { verifier, url: `/api/auth/oauth2/authorize?${parameters}` };
    },

    redeem: (code: string, verifier: string, overrides: Record<string, string> = {}) =>
      token({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: CALLBACK,
        resource: RESOURCE,
        ...overrides,
      }),

    refresh: (refreshToken: string) =>
      token({ grant_type: "refresh_token", refresh_token: refreshToken, resource: RESOURCE }),
  };
}

export type OauthClient = Awaited<ReturnType<typeof createClient>>;

/** Follow the redirect to the consent page and return its signed query. */
export async function requestConsent(browser: Browser, url: string) {
  const location = (await browser.get(url)).headers.get("Location") ?? "";
  return new URL(location, ORIGIN).search.slice(1);
}

/** Whom the web shows as the user of the session. */
export async function readUserId(browser: Browser) {
  const session = await browser.get("/api/auth/get-session");
  return (await session.json<{ user: { id: string } } | null>())?.user.id ?? "";
}

/** Accept for a team and return the parameters that reach the client. */
export async function approve(browser: Browser, query: string, teamId: string) {
  const response = await browser.post("/api/authorization", {
    oauth_query: query,
    accept: true,
    team_id: teamId,
    user_id: await readUserId(browser),
  });
  const { url } = await response.json<{ url: string }>();
  return new URL(url).searchParams;
}

/** Complete an authorization and return its tokens. */
export async function connectTeam(browser: Browser, client: OauthClient, teamId: string) {
  const { url, verifier } = await client.start();
  const result = await approve(browser, await requestConsent(browser, url), teamId);
  const response = await client.redeem(result.get("code") ?? "", verifier);
  return response.json<Tokens>();
}
