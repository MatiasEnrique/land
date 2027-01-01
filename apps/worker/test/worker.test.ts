import { createExecutionContext, createScheduledController } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import worker from "../src/index";
import { createTeamAs, invite, openBrowser, ORIGIN, readMail, signIn } from "./browser";
import type { Browser } from "./browser";
import { connectMcp, revisions } from "./mcp-client";
import {
  connectTeam,
  createClient,
  readUserId,
  register,
  requestConsent,
  send,
} from "./oauth-client";

const LIMIT = 64 * 1024;

afterEach(() => vi.restoreAllMocks());

/** Call the entry point with other bindings, including invalid ones. */
function fetchWith(
  bindings: object,
  path: string,
  init: RequestInit<IncomingRequestCfProperties> = {},
) {
  const request = new Request(new URL(path, ORIGIN), init);
  return worker.fetch(request, { ...env, ...bindings }, createExecutionContext());
}

function purgeWith(bindings: object = {}) {
  return worker.scheduled(createScheduledController(), { ...env, ...bindings });
}

/** The logs of Land. Every line is a JSON object. */
const readLogs = (lines: Array<unknown>) =>
  lines.map((line) => z.record(z.string(), z.unknown()).parse(JSON.parse(String(line))));

async function connectedToken(email: string) {
  const { browser } = await signIn(email);
  const teamId = await createTeamAs(browser, "Equipo");
  return (await connectTeam(browser, await createClient(), teamId)).access_token;
}

function postMcp(token: string, body: BodyInit) {
  return send("/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
    },
    body,
  });
}

/** A valid JSON message of an exact size. */
function sized(bytes: number) {
  const message = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  return message + " ".repeat(bytes - message.length);
}

/** Send the text in pieces, without announcing its length. */
function chunked(text: string) {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        return controller.close();
      }
      controller.enqueue(bytes.slice(offset, offset + 8192));
      offset += 8192;
    },
  });
}

it("reports the Worker health", async () => {
  const response = await exports.default.fetch("https://land.test/health");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "ok" });
});

it("answers unknown routes and methods without a page", async () => {
  for (const path of ["/api/nada", "/.well-known/nada", "/api/auth/nada"]) {
    const response = await send(path);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: "not_found" });
  }
  const response = await send("/api/connections", { method: "PUT" });
  expect(response.status).toBe(405);
  expect(response.headers.get("Allow")).toBe("GET");
});

it("protects every response", async () => {
  for (const path of ["/health", "/mcp", "/api/connections", "/api/auth/get-session"]) {
    const { headers } = await send(path);
    expect(headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(headers.get("Strict-Transport-Security")).toBe("max-age=31536000");
    expect(headers.get("Cache-Control")).toContain("no-store");
  }
});

describe("hosts and origins", () => {
  it.each(["https://land.test", "http://localhost.other.test:4321", "http://127.0.0.1:4321"])(
    "rejects the host %s",
    async (host) => {
      for (const path of ["/mcp", "/api/auth/get-session", "/api/connections"]) {
        expect((await exports.default.fetch(`${host}${path}`)).status).toBe(403);
      }
    },
  );

  it("rejects a foreign Origin and accepts a terminal client without one", async () => {
    const token = await connectedToken("origen@land.test");
    const call = (headers: Record<string, string>) =>
      send("/mcp", {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          ...headers,
        },
        body: sized(100),
      });
    expect((await call({ Origin: "https://other.test" })).status).toBe(403);
    expect((await call({ Origin: "null" })).status).toBe(403);
    expect((await call({ Origin: ORIGIN })).status).toBe(200);
    expect((await call({})).status).toBe(200);
  });

  it("asks for the Origin on writes that use the web session", async () => {
    const { browser } = await signIn("sin-origen@land.test");
    const cookie = [...browser.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const remove = (headers: Record<string, string>) =>
      send("/api/connections/x", { method: "DELETE", headers: { Cookie: cookie, ...headers } });
    expect((await remove({})).status).toBe(403);
    expect((await remove({ Origin: "https://other.test" })).status).toBe(403);
    expect((await remove({ Origin: ORIGIN })).status).toBe(404);
    const signOut = await send("/api/auth/sign-out", {
      method: "POST",
      headers: { Cookie: cookie },
    });
    expect(signOut.status).toBe(403);
    const link = await send("/api/auth/sign-in/magic-link", {
      method: "POST",
      body: JSON.stringify({ email: "sin-origen@land.test" }),
    });
    expect(link.status).toBe(403);
    expect((await browser.get("/api/connections")).status).toBe(200);
  });
});

describe("limits", () => {
  it("reads at most 64 KiB, also from a body in pieces", async () => {
    const token = await connectedToken("tamanio@land.test");
    expect((await postMcp(token, sized(LIMIT))).status).toBe(200);
    expect((await postMcp(token, sized(LIMIT + 1))).status).toBe(413);
    expect((await postMcp(token, chunked(sized(LIMIT)))).status).toBe(200);
    expect((await postMcp(token, chunked(sized(LIMIT + 1)))).status).toBe(413);
    expect((await register({ relleno: "x".repeat(LIMIT) })).status).toBe(413);
    const { browser } = await signIn("tamanio-web@land.test");
    for (const path of [
      "/api/authorization",
      "/api/auth/oauth2/token",
      "/api/auth/organization/create",
    ]) {
      const response = await browser.post(path, { relleno: "x".repeat(LIMIT) });
      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ code: "too_large" });
    }
  });

  it("does not accept a batch, which would count its calls as one request", async () => {
    const token = await connectedToken("lote@land.test");
    const call = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const response = await postMcp(token, ` ${JSON.stringify([call, { ...call, id: 2 }])}`);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: "invalid_input" });
  });

  it("allows 300 MCP requests per minute to each connection", async () => {
    const { browser } = await signIn("frecuencia@land.test");
    const teamId = await createTeamAs(browser, "Equipo");
    const client = await createClient();
    const first = await connectTeam(browser, client, teamId);
    const [row] = (await env.DB.prepare("select key from rate_limit").all<{ key: string }>())
      .results;
    expect(row?.key).toMatch(/^[0-9a-f]{64}$/);
    expect((await postMcp(first.access_token, sized(100))).status).toBe(200);
    // The counter of this connection is the newest one. Leave it one use below the limit.
    await env.DB.prepare(
      "update rate_limit set count = 299 where rowid = (select max(rowid) from rate_limit)",
    ).run();
    expect((await postMcp(first.access_token, sized(100))).status).toBe(200);
    const limited = await postMcp(first.access_token, sized(100));
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    const second = await connectTeam(browser, client, teamId);
    expect((await postMcp(second.access_token, sized(100))).status).toBe(200);
    await env.DB.prepare("update rate_limit set resets_at = unixepoch()").run();
    expect((await postMcp(first.access_token, sized(100))).status).toBe(200);
  });

  it("allows 10 registrations per minute to each address", async () => {
    for (let count = 0; count < 10; count += 1) {
      expect((await register({}, "192.0.2.1")).status).toBe(201);
    }
    const limited = await register({}, "192.0.2.1");
    expect(limited.status).toBe(429);
    expect(limited.headers.has("Retry-After")).toBe(true);
    expect((await register({}, "192.0.2.2")).status).toBe(201);
  });

  it("sends 5 mails every 15 minutes to each address, whatever its case", async () => {
    const browser = openBrowser();
    const statuses: Array<number> = [];
    const mails = await readMail(async () => {
      for (const email of ["uno@land.test", "UNO@land.test", "uno@land.test"]) {
        for (let count = 0; count < 2; count += 1) {
          statuses.push((await browser.post("/api/auth/sign-in/magic-link", { email })).status);
        }
      }
    });
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    expect(mails).toHaveLength(5);
  });

  it("sends 5 invitations every 15 minutes to each address, and it can still sign in", async () => {
    const { browser: owner } = await signIn("invita-de-mas@land.test");
    const organizationId = await createTeamAs(owner, "Equipo");
    const inviteFrom = (browser: Browser) =>
      browser.post("/api/auth/organization/invite-member", {
        email: "dos@land.test",
        organizationId,
      });
    // Someone who cannot invite does not spend the allowance of the address.
    const { browser: stranger } = await signIn("invita-sin-permiso@land.test");
    for (let count = 0; count < 6; count += 1) {
      expect((await inviteFrom(openBrowser())).status).toBe(401);
      expect((await inviteFrom(stranger)).status).toBe(403);
    }
    const statuses: Array<number> = [];
    const mails = await readMail(async () => {
      for (let count = 0; count < 6; count += 1) {
        const response = await inviteFrom(owner);
        statuses.push(response.status);
        expect(response.headers.has("Retry-After")).toBe(response.status === 429);
      }
    });
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    expect(mails).toHaveLength(5);
    expect((await signIn("dos@land.test")).location).toBe(`${ORIGIN}/team`);
  });

  it("sends 20 invitations every 15 minutes from each user, whatever the team", async () => {
    const { browser: owner } = await signIn("invita-a-todos@land.test");
    const { browser: other } = await signIn("invita-a-una@land.test");
    const statuses: Array<number> = [];
    const mails = await readMail(async () => {
      for (const start of [0, 11]) {
        const organizationId = await createTeamAs(owner, "Equipo");
        for (let index = start; index < start + 11; index += 1) {
          const email = `ajena-${index}@land.test`;
          const invitation = { email, organizationId };
          const response = await owner.post("/api/auth/organization/invite-member", invitation);
          statuses.push(response.status);
        }
      }
      const organizationId = await createTeamAs(other, "Equipo");
      await other.post("/api/auth/organization/invite-member", {
        email: "ajena-21@land.test",
        organizationId,
      });
    });
    expect(statuses).toEqual([...Array.from({ length: 20 }, () => 200), 429, 429]);
    expect(mails).toHaveLength(21);
  });

  it("sends 20 links every 15 minutes to each network", async () => {
    let sent = 0;
    const ask = async (address: string) => {
      sent += 1;
      const email = `red-${sent}@land.test`;
      return (await openBrowser(address).post("/api/auth/sign-in/magic-link", { email })).status;
    };
    await readMail(async () => {
      for (let count = 0; count < 20; count += 1) {
        // An IPv6 user can choose any address of their network.
        expect(await ask(`2001:db8:1:2:${count}::1`)).toBe(200);
      }
      expect(await ask("2001:db8:1:2:ffff::1")).toBe(429);
      expect(await ask("2001:db8:1:3::1")).toBe(200);
      expect(await ask("2001:db8::1")).toBe(200);
      expect(await ask("192.0.2.7")).toBe(200);
      // Both are of 2001:0:0:1, although "::" hides a different part of each one.
      for (let count = 0; count < 10; count += 1) {
        expect(await ask("2001:0:0:1::1")).toBe(200);
        expect(await ask("2001::1:1:1:1:1")).toBe(200);
      }
      expect(await ask("2001::1:1:1:1:2")).toBe(429);
      expect(await ask("2001::2:1:1:1:1")).toBe(200);
      expect(await ask("2001::1")).toBe(200);
      expect(await ask("::1")).toBe(200);
    });
  });
});

/** Count the reads of the keys, with the memory of a new instance. */
function newInstance() {
  const reads = { count: 0 };
  const DB = {
    prepare(query: string) {
      reads.count += query.includes('from "jwks"') ? 1 : 0;
      return env.DB.prepare(query);
    },
    batch: (statements: Array<D1PreparedStatement>) => env.DB.batch(statements),
  };
  const call = async (token: string) => {
    const response = await fetchWith({ DB }, "/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: sized(100),
    });
    return response.status;
  };
  return { reads, call };
}

it("answers MCP with one JSON body and never opens a stream", async () => {
  const token = await connectedToken("sin-flujo@land.test");
  const response = await postMcp(token, sized(100));
  expect(response.headers.get("Content-Type")).toBe("application/json");
  expect((await response.json<{ result: { tools: Array<unknown> } }>()).result.tools).toHaveLength(
    12,
  );
  for (const revision of revisions) {
    const formats: Array<string | null> = [];
    const client = await connectMcp(
      async (url, init) => {
        const answer = await exports.default.fetch(url, init);
        // Notifications have no answer.
        if (init?.method === "POST" && answer.status === 200) {
          formats.push(answer.headers.get("Content-Type"));
        }
        return answer;
      },
      { token, revision },
    );
    await client.callTool({ name: "list", arguments: {} });
    await client.close();
    expect([revision, ...new Set(formats)]).toEqual([revision, "application/json"]);
  }
  for (const method of ["GET", "DELETE"]) {
    for (const version of ["2025-06-18", "2026-07-28"]) {
      const stream = await send("/mcp", {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "text/event-stream",
          "MCP-Protocol-Version": version,
        },
      });
      expect(stream.status).toBe(405);
    }
  }
});

it("does not inspect the structure of D1 to answer", async () => {
  const queries: Array<string> = [];
  const DB = {
    prepare(query: string) {
      queries.push(query);
      return env.DB.prepare(query);
    },
    batch: (statements: Array<D1PreparedStatement>) => env.DB.batch(statements),
  };
  const token = await connectedToken("estructura@land.test");
  for (const path of ["/api/auth/jwks", "/api/connections", "/api/auth/get-session"]) {
    await fetchWith({ DB }, path);
  }
  await fetchWith({ DB }, "/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
    },
    body: sized(100),
  });
  expect(queries).not.toEqual([]);
  expect(queries.filter((query) => /sqlite_|pragma/i.test(query))).toEqual([]);
});

describe("signing keys", () => {
  afterEach(() => vi.useRealTimers());

  it("are read once per minute, or when a token names another one", async () => {
    const token = await connectedToken("claves@land.test");
    const { reads, call } = newInstance();
    expect([await call(token), await call(token), await call(token)]).toEqual([200, 200, 200]);
    expect(reads.count).toBe(1);

    // Someone deletes the keys. The provider creates another one for the next token.
    await env.DB.prepare("delete from jwks").run();
    const renewed = await connectedToken("claves-nuevas@land.test");
    expect(await call(renewed)).toBe(200);
    expect(reads.count).toBe(2);
    expect(await call(token)).toBe(401);
  });

  it("stop working at most one minute after they are deleted", async () => {
    const token = await connectedToken("clave-borrada@land.test");
    const { call } = newInstance();
    expect(await call(token)).toBe(200);
    await env.DB.prepare("delete from jwks").run();
    vi.setSystemTime(Date.now() + 61 * 1000);
    expect(await call(token)).toBe(401);
  });

  it("do not accept what is not a token, once they are in memory", async () => {
    const token = await connectedToken("clave-en-memoria@land.test");
    const { call } = newInstance();
    expect(await call(token)).toBe(200);
    for (const wrong of ["", "a", "a.b.c", "e30.e30.x", `${btoa("no es json")}.b.c`]) {
      expect(await call(wrong)).toBe(401);
    }
    expect(await call(token)).toBe(200);
  });
});

describe("failures", () => {
  const broken = {
    prepare() {
      throw new Error("D1_ERROR secreto-interno");
    },
    batch() {
      throw new Error("D1_ERROR secreto-interno");
    },
  };

  it("answers 503 without details while D1 is not available", async () => {
    const token = await connectedToken("caida@land.test");
    const response = await fetchWith({ DB: broken }, "/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: "{}",
    });
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('{"code":"temporarily_unavailable"}');
  });

  it("gives OAuth clients a standard error and logs that the provider failed", async () => {
    const lines: Array<string> = [];
    vi.spyOn(console, "log").mockImplementation((line) => void lines.push(String(line)));
    const failing = {
      prepare(query: string) {
        return query.includes("oauth_refresh_token") ? broken.prepare() : env.DB.prepare(query);
      },
    };
    const { clientId } = await createClient();
    const response = await fetchWith({ DB: failing }, "/api/auth/oauth2/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: "token",
      }),
    });
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('{"error":"temporarily_unavailable"}');
    const logged = lines.join("\n");
    expect(logged).toContain('"operation":"identity","result":"database_failed"');
    expect(logged).not.toContain("secreto-interno");
  });

  it("does not say that a person cannot invite when it could not check", async () => {
    const { browser } = await signIn("sin-comprobar@land.test");
    const organizationId = await createTeamAs(browser, "Equipo");
    const cookie = [...browser.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const failing = {
      prepare(query: string) {
        return query.includes('from "member"') ? broken.prepare() : env.DB.prepare(query);
      },
    };
    const response = await fetchWith({ DB: failing }, "/api/auth/organization/invite-member", {
      method: "POST",
      headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ organizationId, email: "nueva@land.test" }),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ code: "temporarily_unavailable" });
  });

  it("never prints an exception of the provider", async () => {
    const { browser } = await signIn("excepcion@land.test");
    const cookie = [...browser.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const lines: Array<string> = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...values) => {
        lines.push(
          values.map((value) => (value instanceof Error ? value.stack : String(value))).join(" "),
        );
      });
    }
    const response = await fetchWith({ DB: broken }, "/api/auth/get-session", {
      headers: { Cookie: cookie },
    });
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('{"code":"temporarily_unavailable"}');
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({ requestId: expect.any(String) });
      expect(line).not.toMatch(/secreto-interno|D1_ERROR/);
    }
  });

  it.each([
    ["the secret", ORIGIN, { BETTER_AUTH_SECRET: undefined }],
    ["a long secret", ORIGIN, { BETTER_AUTH_SECRET: "corto" }],
    ["the mail of a remote installation", "https://land.ciber.ar", {}],
  ])("stays closed without %s", async (_name, origin, bindings) => {
    const incomplete = { LAND_ORIGIN: origin, ...bindings };
    for (const path of ["/mcp", "/api/auth/get-session", "/api/connections"]) {
      expect((await fetchWith(incomplete, `${origin}${path}`)).status).toBe(503);
    }
    expect((await fetchWith(incomplete, `${origin}/health`)).status).toBe(200);
  });
});

/** Answer like the mail provider and keep what it received. */
function mockResend(status: number, body: object) {
  const sent: Array<{ url: string; authorization: string | null; mail: unknown }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    // A provider that does not answer must not hold the request.
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const authorization = request.headers.get("Authorization");
    sent.push({ url: request.url, authorization, mail: await request.json() });
    return Response.json(body, { status });
  });
  return sent;
}

describe("a remote installation", () => {
  const remote = "https://land.ciber.ar";
  const bindings = {
    LAND_ORIGIN: remote,
    RESEND_API_KEY: "re_clave",
    MAIL_FROM: "Land <land@land.test>",
  };

  function requestLink(email: string) {
    return fetchWith(bindings, `${remote}/api/auth/sign-in/magic-link`, {
      method: "POST",
      headers: { Origin: remote, "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
  }

  it("sends its mail through the provider and signs in with a secure cookie", async () => {
    const sent = mockResend(200, { id: "correo" });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect((await requestLink("remota@land.test")).status).toBe(200);
    expect(sent).toEqual([
      {
        url: "https://api.resend.com/emails",
        authorization: "Bearer re_clave",
        mail: {
          from: "Land <land@land.test>",
          to: "remota@land.test",
          subject: "Tu enlace para entrar a Land",
          text: expect.stringContaining(`${remote}/api/auth/magic-link/verify?`),
        },
      },
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toContain("remota@land.test");

    const link = /https:\/\/[^\s"\\]+/.exec(JSON.stringify(sent[0]?.mail))?.[0] ?? "";
    const response = await fetchWith(bindings, link, { redirect: "manual" });
    expect(response.headers.get("Location")).toBe(`${remote}/team`);
    const [cookie = ""] = response.headers.getSetCookie();
    expect(cookie).toMatch(/^__Secure-.+; HttpOnly; Secure; SameSite=Lax$/);
  });

  it("does not say that it sent a mail that the provider rejected", async () => {
    mockResend(403, { name: "validation_error", message: "secreto-interno", statusCode: 403 });
    const response = await requestLink("rechazada@land.test");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ code: "temporarily_unavailable" });
  });

  it("keeps the invitation of a mail in a secure cookie", async () => {
    const response = await fetchWith(bindings, `${remote}/api/invitations/abc_123`);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`${remote}/invite`);
    expect(response.headers.get("Set-Cookie")).toBe(
      "land_invitation=abc_123; Path=/api/invitation; Max-Age=172800; HttpOnly; SameSite=Lax; Secure",
    );
  });
});

it("logs what happened without who, where or with what", async () => {
  const lines: Array<string> = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...values) => {
      lines.push(values.map(String).join(" "));
    });
  }
  const browser = openBrowser();
  await browser.post("/api/auth/sign-in/magic-link", { email: "senuelo@land.test" });
  const mail = lines.find((line) => line.includes("[correo local]")) ?? "";
  const link = /https?:\/\/\S+/.exec(mail)?.[0] ?? "";
  await browser.get(link);
  const teamId = await createTeamAs(browser, "Equipo Señuelo");
  const { access_token: token } = await connectTeam(browser, await createClient(), teamId);
  const mcp = await connectMcp((url, init) => exports.default.fetch(url, init), { token });
  await mcp.callTool({
    name: "submit",
    arguments: {
      idempotency_key: crypto.randomUUID(),
      repo: "github.com/senuelo/secreto",
      source_ref: "refs/heads/senuelo",
      source_sha: "a".repeat(40),
      target_ref: "refs/heads/main",
    },
  });
  await mcp.close();
  await send(`/mcp?token=${token}`, { method: "POST", headers: { Authorization: "Bearer falso" } });
  await fetchWith({ DB: undefined }, "/api/connections?correo=senuelo");

  const logged = lines.filter((line) => !line.includes("[correo local]"));
  expect(logged.length).toBeGreaterThan(5);
  for (const line of logged) {
    expect(JSON.parse(line)).toMatchObject({
      operation: expect.any(String),
      result: expect.anything(),
    });
    expect(line).not.toMatch(/senuelo|señuelo|secreto|a{40}|Bearer|http/i);
    expect(line).not.toContain(token);
    expect(line).not.toContain(teamId);
  }
  expect(logged.join("\n")).toContain('"operation":"submit"');
});

async function ids(sql: string) {
  return (await env.DB.prepare(sql).raw<[string]>()).flat();
}

it("purges identity rows that no longer have any effect", async () => {
  // Rows of the other tests can also be old by now. Count only the ones below.
  await purgeWith();
  await env.DB.batch([
    env.DB.prepare("insert into rate_limit values ('vencido', 1, unixepoch() - 1)"),
    env.DB.prepare("insert into rate_limit values ('vigente', 1, unixepoch() + 60)"),
    env.DB.prepare("insert into authorization_request values ('vencida', '', unixepoch() - 1)"),
    env.DB.prepare(
      `insert into connection (connection_id, team_id, user_id, membership_id, client_id, created_at)
       values ('abandonada', 't', 'u', 'm', 'c', unixepoch() - 90000),
         ('reciente', 't', 'u', 'm', 'c', unixepoch())`,
    ),
  ]);
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  await purgeWith();
  expect(readLogs(log.mock.calls.flat())).toEqual([
    { operation: "purge_identity", result: "ok", duration_ms: expect.any(Number), rows: 1 },
    { operation: "purge_history", result: "ok", duration_ms: expect.any(Number), rows: 2 },
  ]);
  expect(await ids("select key from rate_limit where key like 'v%'")).toEqual(["vigente"]);
  expect(await ids("select request_id from authorization_request")).toEqual([]);
  expect(await ids("select connection_id from connection where team_id = 't'")).toEqual([
    "reciente",
  ]);
});

it("purges the queue even if the purge of identities fails, and fails after it", async () => {
  await env.DB.prepare("insert into rate_limit values ('vencido', 1, unixepoch() - 1)").run();
  let calls = 0;
  const DB = {
    prepare: (query: string) => env.DB.prepare(query),
    batch(statements: Array<D1PreparedStatement>) {
      calls += 1;
      return calls === 1
        ? Promise.reject(new Error("D1_ERROR secreto-interno"))
        : env.DB.batch(statements);
    },
  };
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  await expect(purgeWith({ DB })).rejects.toThrow("The purge did not finish");
  expect(readLogs(log.mock.calls.flat())).toMatchObject([
    { operation: "purge_identity", result: "database_failed", rows: 0 },
    { operation: "purge_history", result: "ok" },
  ]);
  expect(await ids("select key from rate_limit where key = 'vencido'")).toEqual([]);
});

it("catches up with a purge that was late", async () => {
  await env.DB.prepare(
    `insert into rate_limit select 'atrasado-' || value, 1, unixepoch() - 1 from json_each(?)`,
  )
    .bind(JSON.stringify(Array.from({ length: 1200 }, (_, index) => index)))
    .run();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  await purgeWith();
  expect(await ids("select key from rate_limit where key like 'atrasado-%'")).toEqual([]);
});

it("keeps what is in use and purges the identities that expired", async () => {
  const { browser } = await signIn("en-uso@land.test");
  const teamId = await createTeamAs(browser, "Equipo");
  const client = await createClient();
  const tokens = await connectTeam(browser, client, teamId);
  const unused = await createClient();
  const old = await createClient();
  const returning = await createClient();
  const { link } = await invite(browser, teamId, "en-espera@land.test");
  const { browser: absent } = await signIn("ausente@land.test");
  const expired = await connectTeam(absent, client, await createTeamAs(absent, "Equipo"));
  const expiredUser = await readUserId(absent);
  await env.DB.batch([
    env.DB.prepare(
      "update oauth_client set created_at = ?1, updated_at = ?1 where client_id in (?2, ?3, ?4)",
    ).bind(
      new Date(Date.now() - 91 * 86_400_000).toISOString(),
      client.clientId,
      old.clientId,
      returning.clientId,
    ),
    env.DB.prepare(
      `insert into invitation 
         (id, organization_id, email, role, status, expires_at, created_at, inviter_id)
       select id || suffix, organization_id, suffix, role, status, '2020-01-03T00:00:00.000Z',
         '2020-01-01T00:00:00.000Z', inviter_id
       from invitation, (select 'vencida' as suffix)
       where email = 'en-espera@land.test'`,
    ),
    env.DB.prepare(
      `insert into verification (id, identifier, value, expires_at, created_at, updated_at)
       values ('enlace-vencido', 'x', 'x', ?1, ?1, ?1)`,
    ).bind("2020-01-01T00:00:00.000Z"),
    env.DB.prepare("update oauth_refresh_token set expires_at = ? where user_id = ?").bind(
      "2020-01-01T00:00:00.000Z",
      expiredUser,
    ),
    env.DB.prepare("update session set expires_at = ? where user_id = ?").bind(
      "2020-01-01T00:00:00.000Z",
      expiredUser,
    ),
    env.DB.prepare("update oauth_consent set created_at = ?").bind(
      new Date(Date.now() - 2 * 86_400_000).toISOString(),
    ),
  ]);
  // This client did not connect since it registered, and its user is choosing a team now.
  const query = await requestConsent(browser, (await returning.start()).url);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  await purgeWith();

  expect((await browser.get(`/api/authorization?${query}`)).status).toBe(200);
  expect((await browser.get("/api/connections")).status).toBe(200);
  expect((await postMcp(tokens.access_token, sized(100))).status).toBe(200);
  expect((await postMcp(expired.access_token, sized(100))).status).toBe(401);
  expect(await ids("select id from verification where id = 'enlace-vencido'")).toEqual([]);
  for (const table of ["session", "oauth_refresh_token", "oauth_consent"]) {
    const users = await ids(`select user_id from ${table}`);
    expect(users).toContain(await readUserId(browser));
    expect(users).not.toContain(expiredUser);
  }
  expect((await client.refresh(tokens.refresh_token)).status).toBe(200);
  const clients = await ids("select client_id from oauth_client");
  expect(clients).toEqual(expect.arrayContaining([client.clientId, unused.clientId]));
  expect(clients).not.toContain(old.clientId);
  const invitations = await ids("select id from invitation");
  expect(invitations).toContain(link.split("/").at(-1));
  expect(invitations.filter((id) => id.endsWith("vencida"))).toEqual([]);
});
