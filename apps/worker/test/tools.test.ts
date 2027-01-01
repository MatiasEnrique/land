import type { JSONObject } from "@modelcontextprotocol/client";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { Actor } from "../src/auth/actor";
import { createMcp } from "../src/mcp";
import type { ToolCallEvent } from "../src/mcp";
import { beginPublish } from "../src/queue/begin-publish";
import { failure } from "../src/queue/result";
import { callTool, connectMcp } from "./mcp-client";
import { holdClaim, newSha, queueAttempt } from "./queue-fixture";
import {
  connect,
  createTeam,
  joinAsAdmin,
  joinTeam,
  removeMember,
  reviewChangesOf,
  revokeConnection,
  setRole,
} from "./team-fixture";

const uuid = expect.stringMatching(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
const time = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
const newKey = () => ({ idempotency_key: crypto.randomUUID() });

const clients: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

/** A client of one connection, with the events its calls report. */
async function openClient(actor: Actor) {
  const events: Array<ToolCallEvent> = [];
  const mcp = createMcp({
    database: env.DB,
    actor,
    cursorSecret: "test-secret",
    checkDatabase: async () => {},
    onToolCall: (event) => events.push(event),
  });
  const client = await connectMcp((url, init) => mcp.fetch(new Request(url, init)));
  clients.push(client);
  return {
    events,
    listTools: async () => (await client.listTools()).tools,
    call: (name: string, input: JSONObject = {}) => callTool(client, name, input),
    /** Call a tool that must succeed and return one text field of its data. */
    field: async (name: string, input: JSONObject, field: string) => {
      const result = await callTool(client, name, input);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      return z.string().parse(result.ok ? result.data[field] : undefined);
    },
  };
}

interface ToolCase {
  /** Arguments that work once for this member, on rows created for them. */
  arrange: (member: Actor) => Promise<JSONObject>;
  data: object;
  /** What a member of another team gets with the same arguments. */
  foreign: object;
  /** For writes, a change that makes it another request. */
  change?: () => JSONObject;
}

const onAttempt = async (member: Actor) => ({
  ...newKey(),
  attempt_id: await queueAttempt(member),
});
const onClaim = async (member: Actor) => ({ ...newKey(), ...(await holdClaim(member)) });
const lease = { attempt_id: uuid, claim_id: uuid, expires_at: time, policy: "squash" };
const publication = {
  publication_id: uuid,
  base_sha: expect.any(String),
  candidate_sha: expect.any(String),
  attempt_ids: [uuid, uuid],
  outcome: "pending",
  started_at: time,
};
const onBatch = async (member: Actor) => ({
  ...newKey(),
  publication_id: crypto.randomUUID(),
  base_sha: newSha(),
  candidate_sha: newSha(),
  items: [{ ...(await holdClaim(member)) }, { ...(await holdClaim(member)) }],
});

const cases: Record<string, ToolCase> = {
  submit: {
    arrange: async (member) => ({
      ...newKey(),
      repo: "github.com/equipo/proyecto",
      source_ref: "refs/heads/correccion",
      source_sha: newSha(),
      target_ref: "refs/heads/main",
      retry_of: await queueAttempt(member, {
        state: "conflict",
        reason: "merge_conflict",
        ended_at: 1,
      }),
    }),
    data: {
      implementation_id: uuid,
      attempt_id: uuid,
      state: "queued",
      created: true,
    },
    foreign: failure("not_found"),
    change: () => ({ source_sha: newSha() }),
  },
  list: {
    arrange: async (member) => {
      await queueAttempt(member);
      return {};
    },
    data: { items: [expect.objectContaining({ state: "queued" })], next_cursor: null },
    foreign: { ok: true, data: { items: [], next_cursor: null } },
  },
  status: {
    arrange: async (member) => {
      const implementationId = crypto.randomUUID();
      await queueAttempt(member, { implementation_id: implementationId });
      return { implementation_id: implementationId };
    },
    data: { items: [expect.objectContaining({ state: "queued" })], next_cursor: null },
    foreign: failure("not_found"),
  },
  cancel: {
    arrange: onAttempt,
    data: { attempt_id: uuid, state: "cancelled" },
    foreign: failure("not_found"),
    change: () => ({ attempt_id: crypto.randomUUID() }),
  },
  claim: {
    arrange: onAttempt,
    data: lease,
    foreign: failure("not_found"),
    change: () => ({ attempt_id: crypto.randomUUID() }),
  },
  renew: {
    arrange: onClaim,
    data: lease,
    foreign: failure("not_found"),
    change: () => ({ claim_id: crypto.randomUUID() }),
  },
  release: {
    arrange: onClaim,
    data: { attempt_id: uuid, state: "queued" },
    foreign: failure("not_found"),
    change: () => ({ claim_id: crypto.randomUUID() }),
  },
  approve: {
    arrange: async (member) => {
      await setRole(member, "owner");
      return { ...newKey(), ...(await holdClaim(member, { queue: "review" })) };
    },
    data: {
      attempt_id: uuid,
      state: "queued",
      repo: "github.com/equipo/proyecto",
      target_ref: "refs/heads/main",
    },
    foreign: failure("not_found"),
    change: () => ({ claim_id: crypto.randomUUID() }),
  },
  conflict: {
    arrange: async (member) => ({ ...(await onClaim(member)), reason: "merge_conflict" }),
    data: { attempt_id: uuid, state: "conflict" },
    foreign: failure("not_found"),
    change: () => ({ reason: "missing_commit" }),
  },
  begin_publish: {
    arrange: onBatch,
    data: publication,
    foreign: failure("claims_not_current"),
    change: () => ({ candidate_sha: newSha() }),
  },
  finish_publish: {
    arrange: async (member) => {
      const batch = await onBatch(member);
      expect(await beginPublish(env.DB, member, batch)).toMatchObject({ ok: true });
      return {
        ...newKey(),
        publication_id: batch.publication_id,
        outcome: "accepted",
        evidence: "push_accepted",
      };
    },
    data: { ...publication, outcome: "accepted" },
    foreign: failure("not_found"),
    change: () => ({ evidence: "ancestor" }),
  },
};
const tools = Object.entries(cases);
const writes = tools.flatMap(([name, { change, ...rest }]) =>
  change === undefined ? [] : [[name, { change, ...rest }] as const],
);

it("covers every registered tool", async () => {
  const client = await openClient(await joinTeam(await createTeam()));
  const registered = (await client.listTools()).filter((tool) => tool.name !== "land_status");
  expect(registered.map((tool) => tool.name)).toEqual(tools.map(([name]) => name));
  expect(
    registered.filter((tool) => tool.annotations?.readOnlyHint !== true).map((tool) => tool.name),
  ).toEqual(writes.map(([name]) => name));
});

describe.each(tools)("%s", (name, { arrange, data, foreign }) => {
  it("works for a member", async () => {
    const member = await joinTeam(await createTeam());
    const input = await arrange(member);
    const client = await openClient(member);
    expect(await client.call(name, input)).toEqual({ ok: true, data });
    expect(client.events).toEqual([
      {
        tool: name,
        outcome: "ok",
        durationMs: expect.any(Number),
        rows: name.endsWith("_publish") ? 2 : 1,
      },
    ]);
  });

  it.each([
    ["a removed member", removeMember],
    ["a revoked connection", revokeConnection],
  ])("denies %s", async (_who, revoke) => {
    const member = await joinTeam(await createTeam());
    const input = await arrange(member);
    const client = await openClient(member);
    await revoke(member);
    expect(await client.call(name, input)).toEqual(failure("forbidden"));
  });

  it("treats the rows of another team as unknown", async () => {
    const member = await joinTeam(await createTeam());
    const input = await arrange(member);
    const stranger = await openClient(await joinTeam(await createTeam()));
    expect(await stranger.call(name, input)).toEqual(foreign);
    // The rows did not change, so the request still works for its team.
    const client = await openClient(member);
    expect(await client.call(name, input)).toEqual({ ok: true, data });
  });
});

describe.each(writes)("%s", (name, { arrange, change }) => {
  it("repeats the first result for the same key, only while the member has access", async () => {
    const member = await joinTeam(await createTeam());
    const input = await arrange(member);
    const client = await openClient(member);
    const first = await client.call(name, input);
    expect(first.ok).toBe(true);
    expect(await client.call(name, input)).toEqual(first);
    await removeMember(member);
    expect(await client.call(name, input)).toEqual(failure("forbidden"));
  });

  it("rejects the same key with other arguments", async () => {
    const member = await joinTeam(await createTeam());
    const input = await arrange(member);
    const client = await openClient(member);
    await client.call(name, input);
    expect(await client.call(name, { ...input, ...change() })).toEqual(failure("key_reused"));
  });
});

it("rejects the cursor of another team", async () => {
  const member = await joinTeam(await createTeam());
  await queueAttempt(member);
  await queueAttempt(member);
  const client = await openClient(member);
  const cursor = await client.field("list", { limit: 1 }, "next_cursor");
  expect(await client.call("list", { limit: 1, cursor })).toMatchObject({
    ok: true,
    data: { next_cursor: null },
  });
  const outsider = await joinTeam(await createTeam());
  await queueAttempt(outsider);
  const stranger = await openClient(outsider);
  expect(await stranger.call("list", { limit: 1, cursor })).toEqual(failure("invalid_cursor"));
});

it("takes a change from submit to integrated, with a conflict on the way", async () => {
  const teamId = await createTeam("preserve");
  const member = await joinTeam(teamId);
  const author = await openClient(member);
  const integrator = await openClient(await joinTeam(teamId));
  const branch = { repo: "github.com/equipo/proyecto", target_ref: "refs/heads/main" };
  const version = { ...branch, source_ref: "refs/heads/stock", source_sha: newSha() };

  const attempt = await author.field("submit", { ...newKey(), ...version }, "attempt_id");
  const claimed = { attempt_id: attempt };
  const claim = await integrator.field("claim", { ...newKey(), ...claimed }, "claim_id");
  const returned = { ...claimed, claim_id: claim, reason: "merge_conflict" };
  await integrator.field("conflict", { ...newKey(), ...returned }, "state");

  const correction = { ...version, source_sha: newSha(), retry_of: attempt };
  const submitted = await author.call("submit", { ...newKey(), ...correction });
  const { attempt_id, implementation_id } = z
    .object({ attempt_id: z.string(), implementation_id: z.string() })
    .parse(submitted.ok ? submitted.data : undefined);
  expect(await integrator.call("list", branch)).toMatchObject({
    data: { items: [{ attempt_id, retry_of: attempt, source_sha: correction.source_sha }] },
  });

  const item = { attempt_id };
  const claim_id = await integrator.field("claim", { ...newKey(), ...item }, "claim_id");
  await integrator.field("renew", { ...newKey(), ...item, claim_id }, "expires_at");
  const candidate = {
    ...newKey(),
    publication_id: crypto.randomUUID(),
    base_sha: newSha(),
    candidate_sha: newSha(),
    items: [{ ...item, claim_id }],
  };
  const authorized = await integrator.call("begin_publish", candidate);
  expect(authorized).toMatchObject({ ok: true, data: { outcome: "pending" } });
  expect(await author.call("cancel", { ...newKey(), ...item })).toEqual(failure("invalid_state"));

  // Another connection of the team recovers the publication after a restart.
  const recovery = await openClient(await connect(member));
  expect(await recovery.call("list", { state: "publishing" })).toMatchObject({
    data: { items: [{ attempt_id, publication: { publication_id: candidate.publication_id } }] },
  });
  const proof = { publication_id: candidate.publication_id, outcome: "accepted" };
  expect(
    await recovery.call("finish_publish", { ...newKey(), ...proof, evidence: "push_rejected" }),
  ).toEqual(failure("insufficient_evidence"));
  await recovery.field(
    "finish_publish",
    { ...newKey(), ...proof, evidence: "ancestor" },
    "outcome",
  );

  // The repeated permission is history. The current state says that the push already entered.
  expect(await integrator.call("begin_publish", candidate)).toEqual(authorized);
  expect(await author.call("status", { implementation_id })).toMatchObject({
    data: {
      items: [
        { attempt_id, state: "integrated", publication: { outcome: "accepted" } },
        { attempt_id: attempt, state: "conflict", reason: "merge_conflict" },
      ],
    },
  });
});

it("integrates a reviewed change only after its approval, and its correction after another", async () => {
  const teamId = await createTeam();
  const member = await joinTeam(teamId);
  await reviewChangesOf(member);
  const author = await openClient(member);
  const reviewer = await openClient(await joinAsAdmin(teamId));
  const integrator = await openClient(await joinTeam(teamId));
  const version = {
    repo: "github.com/equipo/proyecto",
    source_ref: "refs/heads/stock",
    source_sha: newSha(),
    target_ref: "refs/heads/main",
  };
  const claim = async (client: typeof author, attempt_id: string) => ({
    attempt_id,
    claim_id: await client.field("claim", { ...newKey(), attempt_id }, "claim_id"),
  });
  const waiting = async (client: typeof author, input: JSONObject = {}) => {
    const page = await client.call("list", input);
    return page.ok ? page.data["items"] : page;
  };

  const first = await author.field("submit", { ...newKey(), ...version }, "attempt_id");
  expect(await waiting(integrator)).toEqual([]);
  expect(await waiting(reviewer, { queue: "review" })).toMatchObject([
    { attempt_id: first, queue: "review", state: "queued" },
  ]);
  for (const client of [author, integrator]) {
    expect(await client.call("claim", { ...newKey(), attempt_id: first })).toEqual(
      failure("forbidden"),
    );
  }
  const review = { ...(await claim(reviewer, first)), reason: "changes_requested" };
  await reviewer.field("conflict", { ...newKey(), ...review }, "state");

  // The correction is another commit. It waits for its own approval, in front of the rest.
  await author.field("submit", { ...newKey(), ...version, source_sha: newSha() }, "state");
  const correction = { ...version, source_sha: newSha(), retry_of: first };
  const second = await author.field("submit", { ...newKey(), ...correction }, "attempt_id");
  expect(await waiting(integrator)).toEqual([]);
  expect(await waiting(reviewer, { queue: "review" })).toMatchObject([
    { attempt_id: second, retry_of: first },
    { retry_of: null },
  ]);
  const held = await claim(reviewer, second);
  const candidate = () => ({
    ...newKey(),
    publication_id: crypto.randomUUID(),
    base_sha: newSha(),
    candidate_sha: newSha(),
  });
  expect(await reviewer.call("begin_publish", { ...candidate(), items: [held] })).toEqual(
    failure("claims_not_current"),
  );
  await reviewer.field("approve", { ...newKey(), ...held }, "state");
  const [approved] = z.array(z.json()).parse(await waiting(integrator));
  expect(approved).toMatchObject({ attempt_id: second, state: "queued" });
  expect(approved).not.toHaveProperty("queue");

  // The approval was for that commit. If it does not merge, its correction needs another one.
  const unmergeable = { ...(await claim(integrator, second)), reason: "merge_conflict" };
  await integrator.field("conflict", { ...newKey(), ...unmergeable }, "state");
  const rebased = { ...version, source_sha: newSha(), retry_of: second };
  const third = await author.field("submit", { ...newKey(), ...rebased }, "attempt_id");
  expect(await waiting(integrator)).toEqual([]);
  await reviewer.field("approve", { ...newKey(), ...(await claim(reviewer, third)) }, "state");

  // From here it is an ordinary change. A rejected push does not undo the approval.
  expect(await waiting(integrator)).toMatchObject([{ attempt_id: third }]);
  for (const outcome of ["rejected", "accepted"]) {
    const batch = { ...candidate(), items: [await claim(integrator, third)] };
    await integrator.field("begin_publish", batch, "outcome");
    const evidence = outcome === "accepted" ? "push_accepted" : "push_rejected";
    const report = { publication_id: batch.publication_id, outcome, evidence };
    await integrator.field("finish_publish", { ...newKey(), ...report }, "outcome");
  }
  expect(await waiting(author, { state: "integrated" })).toMatchObject([{ attempt_id: third }]);
});
