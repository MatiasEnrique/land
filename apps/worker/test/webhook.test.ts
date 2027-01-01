import type { Client, JSONObject } from "@modelcontextprotocol/client";
import { env, exports } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { createTeamAs, joinAs, ORIGIN, signIn } from "./browser";
import type { Browser } from "./browser";
import { callTool, connectMcp } from "./mcp-client";
import { connectTeam, createClient, send } from "./oauth-client";
import { newSha } from "./queue-fixture";

const url = "https://hooks.example.com/secreto";
const repo = "github.com/equipo/proyecto";
const queued = { event: "queued", queue: "merge", repo, target_ref: "refs/heads/main" };

afterEach(() => vi.restoreAllMocks());

/** Receive the calls of Land, with the answer that `respond` gives to each one. */
function receiveCalls(respond: () => Response | Promise<Response> = () => new Response()) {
  const calls: Array<{ url: string; body: unknown }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    calls.push({ url: request.url, body: await request.json() });
    return respond();
  });
  return calls;
}

/** Keep what Land logs about its calls. The other lines do not matter here. */
function readLogs() {
  const lines: Array<string> = [];
  vi.spyOn(console, "log").mockImplementation((line) => void lines.push(String(line)));
  return {
    lines,
    results: () =>
      lines.flatMap((line) => /"operation":"webhook","result":"([^"]+)"/.exec(line)?.[1] ?? []),
  };
}

const newKey = () => ({ idempotency_key: crypto.randomUUID() });

const save = (browser: Browser, teamId: string, address = url, queue = "merge") =>
  browser.request(`/api/teams/${teamId}/webhooks/${queue}`, {
    method: "PUT",
    body: JSON.stringify({ url: address }),
  });

async function connect(browser: Browser, teamId: string) {
  const { access_token: token } = await connectTeam(browser, await createClient(), teamId);
  return connectMcp(exports.default.fetch.bind(exports.default), { token });
}

const submit = (client: Client, input: JSONObject = {}) =>
  callTool(client, "submit", {
    idempotency_key: crypto.randomUUID(),
    repo,
    source_ref: "refs/heads/cambio",
    source_sha: newSha(),
    target_ref: "refs/heads/main",
    ...input,
  });

async function createProject(name: string) {
  const { browser } = await signIn(`${name}@land.test`);
  const teamId = await createTeamAs(browser, "Equipo");
  return { browser, teamId, client: await connect(browser, teamId) };
}

it("calls the address of the team once for each new attempt", async () => {
  const { browser, teamId, client } = await createProject("avisa");
  const other = await createProject("avisa-aparte");
  const calls = receiveCalls();
  const logs = readLogs();
  expect(await (await save(browser, teamId)).json()).toEqual({ host: "hooks.example.com" });
  expect(calls.splice(0)).toEqual([{ url, body: { event: "test" } }]);

  const version = { source_sha: newSha() };
  expect(await submit(client, version)).toMatchObject({ ok: true, data: { created: true } });
  await vi.waitFor(() => expect(logs.results()).toEqual(["ok"]));
  // The version is already in the queue, the request is not valid, and the team has no address.
  expect(await submit(client, version)).toMatchObject({ ok: true, data: { created: false } });
  expect(await submit(client, { target_ref: "main" })).toMatchObject({ ok: false });
  expect(await submit(other.client)).toMatchObject({ ok: true, data: { created: true } });
  expect(await submit(client, { target_ref: "refs/heads/estable" })).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(logs.results()).toEqual(["ok", "ok"]));
  expect(calls).toEqual([
    { url, body: queued },
    { url, body: { ...queued, target_ref: "refs/heads/estable" } },
  ]);

  const path = `/api/teams/${teamId}/webhooks/merge`;
  expect((await browser.request(path, { method: "DELETE" })).status).toBe(204);
  await submit(client);
  await save(other.browser, other.teamId);
  await submit(other.client);
  await vi.waitFor(() => expect(logs.results()).toHaveLength(3));
  expect(calls).toHaveLength(4);
  expect(logs.lines.join("\n")).not.toMatch(/hooks\.example|secreto|equipo\/proyecto/);
});

it("calls the reviewer when a change waits for a review and the integrator when it passes", async () => {
  const { browser: owner, teamId, client: reviewer } = await createProject("revisa");
  const member = await joinAs(owner, teamId, "revisa-miembro@land.test");
  const author = await connect(member, teamId);
  const members = `/api/teams/${teamId}/reviewed-members`;
  const session = await (
    await member.get("/api/auth/get-session")
  ).json<{ user: { id: string } }>();
  const setting = `${members}/${session.user.id}`;
  expect((await member.request(setting, { method: "PUT" })).status).toBe(403);
  expect((await owner.request(setting, { method: "PUT" })).status).toBe(204);
  expect(await (await owner.get(members)).json()).toEqual({ user_ids: [session.user.id] });

  const calls = receiveCalls();
  const logs = readLogs();
  const reviews = "https://revisa.example.com/secreto";
  await save(owner, teamId);
  await save(owner, teamId, reviews, "review");
  calls.length = 0;
  const submitted = await submit(author);
  expect(submitted).toMatchObject({ ok: true, data: { queue: "review" } });
  await vi.waitFor(() => expect(logs.results()).toEqual(["ok"]));
  expect(calls.splice(0)).toEqual([{ url: reviews, body: { ...queued, queue: "review" } }]);

  const attempt = { attempt_id: submitted.ok ? String(submitted.data["attempt_id"]) : "" };
  const claimed = await callTool(reviewer, "claim", { ...newKey(), ...attempt });
  const claim = { claim_id: claimed.ok ? String(claimed.data["claim_id"]) : "" };
  expect(await callTool(author, "approve", { ...newKey(), ...attempt, ...claim })).toMatchObject({
    error: { code: "forbidden" },
  });
  await callTool(reviewer, "approve", { ...newKey(), ...attempt, ...claim });
  await vi.waitFor(() => expect(logs.results()).toEqual(["ok", "ok"]));
  expect(calls).toEqual([{ url, body: queued }]);

  expect((await owner.request(setting, { method: "DELETE" })).status).toBe(204);
  expect(await submit(author)).toMatchObject({ ok: true, data: { queue: "merge" } });
});

it("queues the change before the address answers, and also if it fails", async () => {
  const { browser, teamId, client } = await createProject("avisa-tarde");
  const logs = readLogs();
  receiveCalls();
  await save(browser, teamId);
  const answer = Promise.withResolvers<Response>();
  receiveCalls(() => answer.promise);
  expect(await submit(client)).toMatchObject({ ok: true, data: { state: "queued" } });
  expect(logs.results()).toEqual([]);
  answer.resolve(new Response(null, { status: 500 }));
  await vi.waitFor(() => expect(logs.results()).toEqual(["failed"]));
  const listed = await callTool(client, "list", {});
  expect(listed.ok && listed.data["items"]).toHaveLength(1);
});

it("makes at most 30 calls per minute for each team", async () => {
  const { browser, teamId, client } = await createProject("avisa-mucho");
  const logs = readLogs();
  const calls = receiveCalls();
  await save(browser, teamId);
  await submit(client);
  await vi.waitFor(() => expect(logs.results()).toEqual(["ok"]));
  // The counter of these calls is the newest one. Leave it one use below the limit.
  await env.DB.prepare(
    "update rate_limit set count = 29 where rowid = (select max(rowid) from rate_limit)",
  ).run();
  await submit(client);
  await vi.waitFor(() => expect(logs.results()).toHaveLength(2));
  expect(await submit(client)).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(logs.results()).toEqual(["ok", "ok", "rate_limited"]));
  expect(calls).toHaveLength(3);
});

it("is for the administration of the team, with its session and from the page", async () => {
  const { browser: owner, teamId } = await createProject("avisa-administra");
  const member = await joinAs(owner, teamId, "avisa-miembro@land.test");
  const calls = receiveCalls();
  const path = `/api/teams/${teamId}/webhooks/review`;
  for (const method of ["GET", "PUT", "DELETE"]) {
    const init = method === "PUT" ? { method, body: JSON.stringify({ url }) } : { method };
    expect((await send(path, { ...init, headers: { Origin: ORIGIN } })).status).toBe(401);
    expect((await member.request(path, init)).status).toBe(403);
  }
  const cookie = [...owner.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  for (const method of ["PUT", "DELETE"]) {
    expect((await send(path, { method, headers: { Cookie: cookie } })).status).toBe(403);
  }
  expect(calls).toEqual([]);
  const response = await owner.post(path, { url });
  expect(response.status).toBe(405);
  expect(response.headers.get("Allow")).toBe("GET, PUT, DELETE");
  expect((await owner.get("/api/teams/a%2Fb/webhooks/merge")).status).toBe(404);
  expect((await owner.get(`/api/teams/${teamId}/webhooks/otra`)).status).toBe(404);
});

it("accepts 10 changes per minute from each person and a body of at most 64 KiB", async () => {
  const { browser, teamId } = await createProject("avisa-cambia");
  receiveCalls();
  const long = await save(browser, teamId, "x".repeat(64 * 1024));
  expect(long.status).toBe(413);
  for (let count = 1; count < 10; count += 1) {
    expect((await save(browser, teamId)).status).toBe(200);
  }
  const limited = await save(browser, teamId);
  expect(limited.status).toBe(429);
  expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
});
