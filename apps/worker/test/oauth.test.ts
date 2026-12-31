import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProvider } from "../src/auth/better-auth";
import { createTeamAs, joinAs, openBrowser, ORIGIN, signIn } from "./browser";
import type { Browser } from "./browser";
import { callTool, connectMcp } from "./mcp-client";
import {
  approve,
  connectTeam,
  createClient,
  readUserId,
  register,
  requestConsent,
  send,
} from "./oauth-client";
import type { Tokens } from "./oauth-client";
import { newSha } from "./queue-fixture";

const fetchWorker = (url: string | URL | Request, init?: RequestInit) =>
  exports.default.fetch(url, init);

it("goes from the 401 challenge to the tools of the chosen team", async () => {
  const denied = await send("/mcp", { method: "POST" });
  expect(denied.status).toBe(401);
  const challenge = denied.headers.get("WWW-Authenticate") ?? "";
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1] ?? "";
  expect(metadataUrl).toBe(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);

  const resource = await (await send(metadataUrl)).json();
  expect(resource).toMatchObject({
    resource: `${ORIGIN}/mcp`,
    authorization_servers: [`${ORIGIN}/api/auth`],
  });
  const server = await (await send("/.well-known/oauth-authorization-server/api/auth")).json();
  expect(server).toMatchObject({
    issuer: `${ORIGIN}/api/auth`,
    authorization_endpoint: `${ORIGIN}/api/auth/oauth2/authorize`,
    token_endpoint: `${ORIGIN}/api/auth/oauth2/token`,
    registration_endpoint: `${ORIGIN}/api/auth/oauth2/register`,
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
  });

  const { browser } = await signIn("ana@land.test");
  const teamId = await createTeamAs(browser, "Equipo A");
  const client = await createClient();
  const tokens = await connectTeam(browser, client, teamId);
  expect(tokens.refresh_token).toEqual(expect.any(String));
  const mcp = await connectMcp(fetchWorker, { baseUrl: ORIGIN, token: tokens.access_token });
  try {
    const { tools } = await mcp.listTools();
    expect(tools).toHaveLength(11);
    expect((await mcp.callTool({ name: "land_status" })).content).toEqual([
      { type: "text", text: "ok" },
    ]);
    expect(await callTool(mcp, "list", {})).toEqual({
      ok: true,
      data: { items: [], next_cursor: null },
    });
  } finally {
    await mcp.close();
  }
});

/** The provider of the Worker, to use what no route offers. */
function createLocalProvider() {
  return createProvider({
    database: env.DB,
    origin: ORIGIN,
    secret: env.BETTER_AUTH_SECRET ?? "",
    sendMail: () => Promise.resolve(),
  });
}

/** Call one tool with a token and return its result. */
async function callAs(token: string, name: string, input: Record<string, string | Array<string>>) {
  const mcp = await connectMcp(fetchWorker, { baseUrl: ORIGIN, token });
  try {
    return await callTool(mcp, name, input);
  } finally {
    await mcp.close();
  }
}

function submitAs(token: string) {
  return callAs(token, "submit", {
    idempotency_key: crypto.randomUUID(),
    repo: "github.com/equipo/proyecto",
    source_ref: "refs/heads/cambio",
    source_sha: newSha(),
    target_ref: "refs/heads/main",
  });
}

/** What the resource answers to a token, before any protocol. */
async function statusOf(token: string) {
  const response = await send("/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: "{}",
  });
  return response.status;
}

async function connections(browser: Browser) {
  const response = await browser.get("/api/connections");
  return (await response.json<{ items: Array<{ id: string; team_name: string }> }>()).items;
}

async function countAttempts() {
  return env.DB.prepare("select count(*) as total from attempt").first("total");
}

describe("the authorization", () => {
  it("describes the client with verified data and ends when the user cancels", async () => {
    const { browser } = await signIn("cancela@land.test");
    await createTeamAs(browser, "Equipo");
    const client = await createClient("Cliente\u202e <b>falso</b>");
    const { url } = await client.start({ state: "estado" });
    const query = await requestConsent(browser, url);
    expect(await (await browser.get(`/api/authorization?${query}`)).json()).toEqual({
      client_name: "Cliente <b>falso</b>",
      redirect_uri: "http://localhost:43210/callback",
    });
    const response = await browser.post("/api/authorization", {
      oauth_query: query,
      accept: false,
    });
    const result = new URL((await response.json<{ url: string }>()).url);
    expect(result.origin + result.pathname).toBe("http://localhost:43210/callback");
    expect(result.searchParams.get("error")).toBe("access_denied");
    expect(result.searchParams.get("state")).toBe("estado");
    expect(result.searchParams.has("code")).toBe(false);
    expect(await connections(browser)).toEqual([]);
  });

  it("asks again for each request, even for a client that was accepted before", async () => {
    const { browser } = await signIn("repite@land.test");
    const teamId = await createTeamAs(browser, "Equipo");
    const client = await createClient();
    await connectTeam(browser, client, teamId);
    const { url } = await client.start();
    const location = (await browser.get(url)).headers.get("Location");
    expect(location).toMatch(/^\/connect\?|\/\/localhost:4321\/connect\?/);
  });

  it("rejects a team of others, a changed query and a missing session", async () => {
    const { browser } = await signIn("intrusa@land.test");
    const { browser: owner } = await signIn("titular@land.test");
    const foreignTeam = await createTeamAs(owner, "Ajeno");
    const client = await createClient();
    const query = await requestConsent(browser, (await client.start()).url);
    const userId = await readUserId(browser);
    const decide = (oauthQuery: string, from = browser) =>
      from.post("/api/authorization", {
        oauth_query: oauthQuery,
        accept: true,
        team_id: foreignTeam,
        user_id: userId,
      });
    expect((await decide(query)).status).toBe(403);
    const changed = await decide(query.replace("43210", "43211"));
    expect(changed.status).toBe(400);
    expect(await changed.json()).toEqual({ code: "authorization_expired" });
    expect((await decide(query, openBrowser())).status).toBe(401);
    expect(await connections(browser)).toEqual([]);
  });

  it("is not accepted for a user that the page did not show", async () => {
    const { browser } = await signIn("primera-cuenta@land.test");
    const shown = await readUserId(browser);
    const query = await requestConsent(browser, (await (await createClient()).start()).url);
    // Another tab of the same browser signs in as somebody else.
    await signIn("segunda-cuenta@land.test", browser);
    const teamId = await createTeamAs(browser, "Equipo");
    const response = await browser.post("/api/authorization", {
      oauth_query: query,
      accept: true,
      team_id: teamId,
      user_id: shown,
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: "session_changed" });
    const opened = await env.DB.prepare(
      "select count(*) as total from connection where team_id = ?",
    )
      .bind(teamId)
      .first("total");
    expect(opened).toBe(0);
  });

  it("does not ask to sign in again, whatever the client wants", async () => {
    const { browser } = await signIn("otra-vez@land.test");
    const client = await createClient();
    for (const parameters of [{ prompt: "login" }, { prompt: "none" }, { max_age: "0" }]) {
      const { url } = await client.start(parameters);
      const location = (await browser.get(url)).headers.get("Location") ?? "";
      const { pathname, searchParams } = new URL(location, ORIGIN);
      expect(pathname).toBe("/connect");
      expect(searchParams.has("sig")).toBe(true);
      expect(searchParams.has(Object.keys(parameters)[0] ?? "")).toBe(false);
    }
  });

  it("allows 10 decisions per minute to each user", async () => {
    const { browser } = await signIn("muchas-decisiones@land.test");
    const { browser: other } = await signIn("otra-decision@land.test");
    for (let count = 0; count < 10; count += 1) {
      expect((await browser.post("/api/authorization", {})).status).toBe(400);
    }
    const limited = await browser.post("/api/authorization", {});
    expect(limited.status).toBe(429);
    expect(limited.headers.has("Retry-After")).toBe(true);
    expect((await other.post("/api/authorization", {})).status).toBe(400);
  });

  it("continues after signing in by email", async () => {
    const { browser: owner } = await signIn("vuelve@land.test");
    const teamId = await createTeamAs(owner, "Equipo");
    const client = await createClient();
    const { url, verifier } = await client.start();
    const visitor = openBrowser();
    const page = new URL((await visitor.get(url)).headers.get("Location") ?? "", ORIGIN);
    expect(page.pathname).toBe("/sign-in");

    const { browser, location } = await signIn("vuelve@land.test", visitor, {
      oauth_query: page.search.slice(1),
    });
    const resumed = await browser.get(location ?? "");
    const query = await requestConsent(browser, resumed.headers.get("Location") ?? "");
    const result = await approve(browser, query, teamId);
    expect((await client.redeem(result.get("code") ?? "", verifier)).status).toBe(200);
  });

  it("starts again when it expired or its client is gone", async () => {
    const { browser } = await signIn("tarde@land.test");
    const client = await createClient();
    const query = await requestConsent(browser, (await client.start()).url);
    const expired = { code: "authorization_expired" };
    const changed = query.replace("43210", "43211");
    expect(await (await browser.get(`/api/authorization?${changed}`)).json()).toEqual(expired);
    const signInWithIt = await openBrowser().post("/api/auth/sign-in/magic-link", {
      email: "tarde@land.test",
      oauth_query: changed,
    });
    expect(signInWithIt.status).toBe(400);
    expect(await signInWithIt.json()).toEqual(expired);

    const visitor = openBrowser();
    const { location } = await signIn("tarde@land.test", visitor, { oauth_query: query });
    await env.DB.prepare("update authorization_request set expires_at = unixepoch()").run();
    expect((await visitor.get(location ?? "")).headers.get("Location")).toBe(
      `${ORIGIN}/connect?error=authorization_expired`,
    );

    await env.DB.prepare("delete from oauth_client where client_id = ?")
      .bind(client.clientId)
      .run();
    expect(await (await browser.get(`/api/authorization?${query}`)).json()).toEqual(expired);
  });

  it("cannot be accepted without a connection that Land opened", async () => {
    const { browser } = await signIn("sin-conexion@land.test");
    await createTeamAs(browser, "Equipo");
    const query = await requestConsent(browser, (await (await createClient()).start()).url);
    const cookies = [...browser.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const accepted = createLocalProvider().api.oauth2Consent({
      headers: new Headers({ Cookie: cookies, Origin: ORIGIN }),
      body: { accept: true, oauth_query: query },
    });
    await expect(accepted).rejects.toMatchObject({ body: { error: "access_denied" } });
    expect(await connections(browser)).toEqual([]);
  });

  it("needs a complete decision", async () => {
    const { browser } = await signIn("incompleta@land.test");
    const query = await requestConsent(browser, (await (await createClient()).start()).url);
    for (const body of [
      {},
      { accept: true, oauth_query: query },
      { accept: true, oauth_query: query, team_id: "equipo" },
      { accept: "true", oauth_query: query, team_id: "equipo", user_id: "usuario" },
      { accept: false },
    ]) {
      const response = await browser.post("/api/authorization", body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ code: "invalid_input" });
    }
    expect(await connections(browser)).toEqual([]);
  });

  it("is for Land even if the client does not name the resource", async () => {
    const { browser } = await signIn("sin-recurso@land.test");
    const teamId = await createTeamAs(browser, "Equipo");
    const client = await createClient();
    const { url, verifier } = await client.start();
    const older = new URL(url, ORIGIN);
    older.searchParams.delete("resource");
    const query = await requestConsent(browser, `${older.pathname}${older.search}`);
    const code = (await approve(browser, query, teamId)).get("code") ?? "";
    const { access_token: token } = await (await client.redeem(code, verifier)).json<Tokens>();
    expect(await callAs(token, "list", {})).toMatchObject({ ok: true });
  });
});

describe("invalid requests", () => {
  afterEach(() => vi.useRealTimers());

  it("accepts a code once, with its verifier and return address", async () => {
    const { browser } = await signIn("codigo@land.test");
    const teamId = await createTeamAs(browser, "Equipo");
    const client = await createClient();
    const { url, verifier } = await client.start();
    const code =
      (await approve(browser, await requestConsent(browser, url), teamId)).get("code") ?? "";
    expect((await client.redeem(code, "otro".repeat(12))).status).toBe(400);
    const elsewhere = { redirect_uri: "http://localhost:43210/callback/otro" };
    expect((await client.redeem(code, verifier, elsewhere)).status).toBe(400);
    expect((await client.redeem(code, verifier)).status).toBe(200);
    const reused = await client.redeem(code, verifier);
    expect(reused.status).toBe(400);
    expect(await reused.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("rejects return addresses that are not registered", async () => {
    const { browser } = await signIn("retorno@land.test");
    const client = await createClient();
    const { url } = await client.start({ redirect_uri: "https://other.test/callback" });
    const location = new URL((await browser.get(url)).headers.get("Location") ?? "", ORIGIN);
    expect(location.origin + location.pathname).toBe(`${ORIGIN}/connect`);
    expect(location.searchParams.get("error")).toBe("invalid_redirect");
  });

  it("requires PKCE with S256", async () => {
    const { browser } = await signIn("pkce@land.test");
    const client = await createClient();
    const { url } = await client.start();
    const without = new URL(url, ORIGIN);
    without.searchParams.delete("code_challenge");
    without.searchParams.delete("code_challenge_method");
    const plain = new URL(url, ORIGIN);
    plain.searchParams.set("code_challenge_method", "plain");
    for (const { pathname, search } of [without, plain]) {
      const response = await browser.get(`${pathname}${search}`);
      const location = new URL(response.headers.get("Location") ?? "", ORIGIN);
      expect(location.searchParams.get("error")).toBe("invalid_request");
      expect(location.searchParams.has("sig")).toBe(false);
    }
  });

  it("rejects the resource of another server", async () => {
    const { browser } = await signIn("recurso@land.test");
    const client = await createClient();
    const { url } = await client.start({ resource: "https://other.test/mcp" });
    const location = new URL((await browser.get(url)).headers.get("Location") ?? "");
    expect(location.searchParams.get("error")).toBe("invalid_target");
  });

  it("rejects tokens that are absent, altered or expired without touching the queue", async () => {
    const { browser } = await signIn("vence@land.test");
    const teamId = await createTeamAs(browser, "Equipo");
    const client = await createClient();
    const { access_token: token } = await connectTeam(browser, client, teamId);
    const attempts = await countAttempts();
    const [head, body = "", signature] = token.split(".");
    const claims = { ...JSON.parse(atob(body.replaceAll("-", "+").replaceAll("_", "/"))) };
    const forged = btoa(JSON.stringify({ ...claims, aud: "https://other.test/mcp" }));
    expect(await statusOf("")).toBe(401);
    expect(await statusOf("no-es-un-token")).toBe(401);
    expect(await statusOf(`${head}.${forged.replaceAll("=", "")}.${signature}`)).toBe(401);
    vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
    expect(await statusOf(token)).toBe(401);
    expect(await countAttempts()).toBe(attempts);
  });

  it("rejects a signed token without a connection", async () => {
    const claims = {
      iss: `${ORIGIN}/api/auth`,
      aud: `${ORIGIN}/mcp`,
      sub: "usuario",
      azp: "cliente",
      exp: Math.floor(Date.now() / 1000) + 3600,
    };
    const { token } = await createLocalProvider().api.signJWT({ body: { payload: claims } });
    const response = await send("/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: "{}",
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ code: "unauthorized" });
    expect(response.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  it("rejects a signed token that mixes a connection with another user or client", async () => {
    const { browser } = await signIn("mezcla@land.test");
    const client = await createClient();
    await connectTeam(browser, client, await createTeamAs(browser, "Equipo"));
    const [connection] = await connections(browser);
    const valid = {
      iss: `${ORIGIN}/api/auth`,
      aud: `${ORIGIN}/mcp`,
      sub: await readUserId(browser),
      azp: client.clientId,
      grant_id: connection?.id,
      exp: Math.floor(Date.now() / 1000) + 3600,
    };
    const statusWith = async (claims: object) => {
      const payload = { ...valid, ...claims };
      const { token } = await createLocalProvider().api.signJWT({ body: { payload } });
      return statusOf(token);
    };
    expect(await statusWith({})).not.toBe(401);
    expect(await statusWith({ sub: "otra" })).toBe(401);
    expect(await statusWith({ azp: "otro" })).toBe(401);
    expect(await statusWith({ grant_id: "otra" })).toBe(401);
    expect(await statusWith({ iss: "https://other.test" })).toBe(401);
  });

  it("does not accept the web session as a credential for MCP", async () => {
    const { browser } = await signIn("sesion@land.test");
    await createTeamAs(browser, "Equipo");
    expect((await browser.post("/mcp", {})).status).toBe(401);
    const { access_token: token } = await connectTeam(
      browser,
      await createClient(),
      await createTeamAs(browser, "Otro"),
    );
    expect((await send(`/mcp?access_token=${token}`, { method: "POST" })).status).toBe(401);
  });

  it.each([
    ["https://other.test/callback"],
    ["http://localhost.other.test/callback"],
    ["http://user:clave@localhost:1/callback"],
    ["http://localhost:1/callback#fragmento"],
    ["http://localhost:1/callback?destino=otro"],
    ["http://localhost:1/callback/uno/dos"],
    ["http://localhost:1/otra"],
    ["http://localhost:*/callback"],
    ["http://localhost:99999/callback"],
    ["https://localhost:1/callback"],
    ["https://antigravity.google/oauth-callback/"],
    ["https://antigravity.google.other.test/oauth-callback"],
    ["javascript:alert(1)"],
    ["app://callback"],
  ])("does not register %s", async (uri) => {
    const response = await register({ redirect_uris: ["http://localhost:1/callback", uri] });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_redirect_uri" });
  });

  it("registers public clients only and ignores the metadata it does not use", async () => {
    const response = await register({
      redirect_uris: [
        "http://127.0.0.1:1455/callback/abc_123",
        "https://antigravity.google/oauth-callback",
      ],
      token_endpoint_auth_method: "client_secret_post",
      logo_uri: "https://other.test/logo.png",
      jwks_uri: "https://other.test/jwks.json",
    });
    expect(response.status).toBe(201);
    const client = await response.json();
    expect(client).toMatchObject({ token_endpoint_auth_method: "none" });
    expect(client).not.toHaveProperty("client_secret");
    expect(client).not.toHaveProperty("logo_uri");
    expect(client).not.toHaveProperty("jwks_uri");
  });

  it("does not tie a client to whoever has a web session", async () => {
    const { browser } = await signIn("registra@land.test");
    const response = await browser.post("/api/auth/oauth2/register", {
      client_name: "Cliente",
      redirect_uris: ["http://localhost:1/callback"],
    });
    const { client_id: clientId } = await response.json<{ client_id: string }>();
    const userId = await env.DB.prepare("select user_id from oauth_client where client_id = ?")
      .bind(clientId)
      .first("user_id");
    expect(userId).toBeNull();
  });

  it("registers a client whose name has nothing to show", async () => {
    for (const name of [undefined, 7, "", " \u202e "]) {
      const response = await register({ client_name: name });
      expect(response.status).toBe(201);
      expect(await response.json()).not.toHaveProperty("client_name");
    }
  });
});

describe("the connection", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps its team when the web changes team and when it refreshes", async () => {
    const { browser } = await signIn("dos-equipos@land.test");
    const teamA = await createTeamAs(browser, "Equipo A");
    const teamB = await createTeamAs(browser, "Equipo B");
    const client = await createClient();
    // Two tabs with their own request, answered in the opposite order.
    const tabA = await client.start();
    const tabB = await client.start();
    const queryA = await requestConsent(browser, tabA.url);
    const queryB = await requestConsent(browser, tabB.url);
    const codeB = (await approve(browser, queryB, teamB)).get("code") ?? "";
    const codeA = (await approve(browser, queryA, teamA)).get("code") ?? "";
    const tokensA = await (
      await client.redeem(codeA, tabA.verifier)
    ).json<{
      access_token: string;
      refresh_token: string;
    }>();
    const tokensB = await (
      await client.redeem(codeB, tabB.verifier)
    ).json<{
      access_token: string;
    }>();
    await submitAs(tokensA.access_token);
    await browser.post("/api/auth/organization/set-active", { organizationId: teamB });
    const refreshed = await (
      await client.refresh(tokensA.refresh_token)
    ).json<{
      access_token: string;
    }>();
    const inA = await callAs(refreshed.access_token, "list", {});
    const inB = await callAs(tokensB.access_token, "list", {});
    expect(inA.ok && inA.data.items).toHaveLength(1);
    expect(inB.ok && inB.data.items).toHaveLength(0);
  });

  it("lets a member without administration claim", async () => {
    const { browser: owner } = await signIn("duenia@land.test");
    const teamId = await createTeamAs(owner, "Equipo");
    const member = await joinAs(owner, teamId, "integra@land.test");
    const { access_token: token } = await connectTeam(member, await createClient(), teamId);
    const submitted = await submitAs(token);
    const attemptId = submitted.ok ? String(submitted.data.attempt_id) : "";
    const claimed = await callAs(token, "claim", {
      idempotency_key: crypto.randomUUID(),
      attempt_id: attemptId,
    });
    expect(claimed).toMatchObject({ ok: true, data: { attempt_id: attemptId } });
  });

  it("separates the claims of two connections and survives a refresh", async () => {
    const { browser } = await signIn("dos-maquinas@land.test");
    const teamId = await createTeamAs(browser, "Equipo");
    const client = await createClient();
    const first = await connectTeam(browser, client, teamId);
    const second = await connectTeam(browser, client, teamId);
    const submitted = await submitAs(first.access_token);
    const attemptId = submitted.ok ? String(submitted.data.attempt_id) : "";
    const claimed = await callAs(first.access_token, "claim", {
      idempotency_key: crypto.randomUUID(),
      attempt_id: attemptId,
    });
    const claimId = claimed.ok ? String(claimed.data.claim_id) : "";
    const renew = (token: string) =>
      callAs(token, "renew", {
        idempotency_key: crypto.randomUUID(),
        attempt_id: attemptId,
        claim_id: claimId,
      });
    expect(await renew(second.access_token)).toMatchObject({ error: { code: "claim_lost" } });
    const refreshed = await (
      await client.refresh(first.refresh_token)
    ).json<{
      access_token: string;
    }>();
    expect(await renew(refreshed.access_token)).toMatchObject({ ok: true });
  });

  it("ends alone when its owner disconnects it", async () => {
    const { browser } = await signIn("desconecta@land.test");
    const teamId = await createTeamAs(browser, "Equipo");
    const client = await createClient();
    const first = await connectTeam(browser, client, teamId);
    const [connection] = await connections(browser);
    const second = await connectTeam(browser, client, teamId);
    const id = connection?.id ?? "";

    const { browser: stranger } = await signIn("extrania@land.test");
    const remove = (from: Browser) => from.request(`/api/connections/${id}`, { method: "DELETE" });
    expect((await remove(stranger)).status).toBe(404);
    expect((await remove(browser)).status).toBe(204);
    expect((await remove(browser)).status).toBe(404);

    expect(await statusOf(first.access_token)).toBe(401);
    expect((await client.refresh(first.refresh_token)).status).toBe(400);
    expect(await statusOf(second.access_token)).not.toBe(401);
    expect((await client.refresh(second.refresh_token)).status).toBe(200);
    expect(await connections(browser)).toHaveLength(1);
  });

  it("does not exist for its owner until the client redeems its code", async () => {
    const { browser } = await signIn("sin-canje@land.test");
    const teamId = await createTeamAs(browser, "Equipo");
    const client = await createClient();
    const { url, verifier } = await client.start();
    const result = await approve(browser, await requestConsent(browser, url), teamId);
    expect(await connections(browser)).toEqual([]);
    await client.redeem(result.get("code") ?? "", verifier);
    expect(await connections(browser)).toHaveLength(1);
  });

  it("ends alone, at once, when its client revokes the token", async () => {
    const { browser } = await signIn("revoca-el-cliente@land.test");
    const teamId = await createTeamAs(browser, "Equipo");
    const client = await createClient();
    const first = await connectTeam(browser, client, teamId);
    const second = await connectTeam(browser, client, teamId);
    const response = await send("/api/auth/oauth2/revoke", {
      method: "POST",
      body: new URLSearchParams({
        client_id: client.clientId,
        token: first.refresh_token,
        token_type_hint: "refresh_token",
      }),
    });
    expect(response.status).toBe(200);
    expect(await statusOf(first.access_token)).toBe(401);
    // The revoked token does not count as a stolen one, which would end the other connection.
    expect((await client.refresh(first.refresh_token)).status).toBe(400);
    expect(await connections(browser)).toHaveLength(1);
    expect(await statusOf(second.access_token)).not.toBe(401);
    expect((await client.refresh(second.refresh_token)).status).toBe(200);
  });

  it("survives the purge of the tokens that it already rotated", async () => {
    const { browser } = await signIn("rotada@land.test");
    const teamId = await createTeamAs(browser, "Equipo");
    const client = await createClient();
    const first = await connectTeam(browser, client, teamId);
    const second = await (await client.refresh(first.refresh_token)).json<Tokens>();
    const [connection] = await connections(browser);
    const removed = await env.DB.prepare(
      "delete from oauth_refresh_token where reference_id = ? and rotated_at is not null",
    )
      .bind(connection?.id)
      .run();
    expect(removed.meta.changes).toBe(1);
    expect(await statusOf(second.access_token)).not.toBe(401);
    expect((await client.refresh(second.refresh_token)).status).toBe(200);
    expect(await connections(browser)).toHaveLength(1);

    await env.DB.prepare("delete from oauth_refresh_token where reference_id = ?")
      .bind(connection?.id)
      .run();
    expect(await statusOf(second.access_token)).toBe(401);
    expect(await connections(browser)).toEqual([]);
  });

  it("ends when somebody uses its code again", async () => {
    const { browser } = await signIn("codigo-robado@land.test");
    const teamId = await createTeamAs(browser, "Equipo");
    const client = await createClient();
    const { url, verifier } = await client.start();
    const result = await approve(browser, await requestConsent(browser, url), teamId);
    const code = result.get("code") ?? "";
    const { access_token: token } = await (await client.redeem(code, verifier)).json<Tokens>();
    expect(await statusOf(token)).not.toBe(401);
    expect((await client.redeem(code, verifier)).status).toBe(400);
    expect(await statusOf(token)).toBe(401);
    expect(await connections(browser)).toEqual([]);
  });

  it("survives a repeated refresh, but not the use of an old refresh token", async () => {
    const { browser } = await signIn("renovacion-robada@land.test");
    const teamId = await createTeamAs(browser, "Equipo");
    const client = await createClient();
    const first = await connectTeam(browser, client, teamId);
    const second = await connectTeam(browser, client, teamId);
    const unrelated = await connectTeam(browser, await createClient(), teamId);
    const renewed = await (await client.refresh(first.refresh_token)).json<Tokens>();
    // The client did not receive the answer and asks again at once.
    await client.refresh(first.refresh_token);
    expect(await statusOf(renewed.access_token)).not.toBe(401);
    expect(await connections(browser)).toHaveLength(3);

    vi.setSystemTime(Date.now() + 60 * 1000);
    expect((await client.refresh(first.refresh_token)).status).toBe(400);
    // The provider ends every connection of this user and client. All of them stop at once.
    expect(await statusOf(renewed.access_token)).toBe(401);
    expect(await statusOf(second.access_token)).toBe(401);
    expect(await statusOf(unrelated.access_token)).not.toBe(401);
    expect(await connections(browser)).toHaveLength(1);
  });

  it("ends if the provider failed to renew it and the client asks again too late", async () => {
    const { browser } = await signIn("renovacion-cortada@land.test");
    const teamId = await createTeamAs(browser, "Equipo");
    const client = await createClient();
    const tokens = await connectTeam(browser, client, teamId);
    const [connection] = await connections(browser);
    // The provider marks the token as used and then fails to store the next one.
    await env.DB.prepare(
      "update oauth_refresh_token set revoked = ?1, rotated_at = ?1 where reference_id = ?2",
    )
      .bind(new Date().toISOString(), connection?.id)
      .run();
    expect(await statusOf(tokens.access_token)).not.toBe(401);
    vi.setSystemTime(Date.now() + 60 * 1000);
    expect((await client.refresh(tokens.refresh_token)).status).toBe(400);
    expect(await statusOf(tokens.access_token)).toBe(401);
    expect(await connections(browser)).toEqual([]);
  });

  it("stays without access when its member is removed and invited again", async () => {
    const { browser: owner } = await signIn("equipo@land.test");
    const teamId = await createTeamAs(owner, "Equipo");
    const member = await joinAs(owner, teamId, "vuelve-al-equipo@land.test");
    const client = await createClient();
    const tokens = await connectTeam(member, client, teamId);
    const submitted = await submitAs(tokens.access_token);
    expect(submitted.ok).toBe(true);

    const team = await (
      await owner.get(`/api/auth/organization/get-full-organization?organizationId=${teamId}`)
    ).json<{ members: Array<{ id: string; role: string }> }>();
    const membership = team.members.find(({ role }) => role === "member");
    await owner.post("/api/auth/organization/remove-member", {
      memberIdOrEmail: membership?.id,
      organizationId: teamId,
    });
    expect(await statusOf(tokens.access_token)).toBe(403);
    expect(await connections(member)).toEqual([]);

    await joinAs(owner, teamId, "vuelve-al-equipo@land.test");
    expect(await statusOf(tokens.access_token)).toBe(403);
    expect((await client.refresh(tokens.refresh_token)).status).toBe(400);
    const again = await connectTeam(member, client, teamId);
    const listed = await callAs(again.access_token, "list", {});
    expect(listed.ok && listed.data.items).toHaveLength(1);
  });

  it("keeps working after the web session is closed", async () => {
    const { browser } = await signIn("cierra@land.test");
    const teamId = await createTeamAs(browser, "Equipo");
    const client = await createClient();
    const tokens = await connectTeam(browser, client, teamId);
    await browser.post("/api/auth/sign-out", {});
    expect((await browser.get("/api/connections")).status).toBe(401);
    expect(await statusOf(tokens.access_token)).not.toBe(401);
    expect((await client.refresh(tokens.refresh_token)).status).toBe(200);
  });
});
