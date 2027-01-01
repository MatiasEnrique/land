import type { JSONObject } from "@modelcontextprotocol/client";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { callTool, connectMcp, isValid, revisions } from "../test/mcp-client";
import { queueAttempt } from "../test/queue-fixture";
import { createTeam, joinAsAdmin, joinTeam, reviewChangesOf } from "../test/team-fixture";
import type { Actor } from "./auth/actor";
import { createMcp } from "./mcp";
import type { McpOptions } from "./mcp";
import { errorCodes, failure } from "./queue/result";
import type { ErrorCode } from "./queue/result";

const stranger: Actor = {
  userId: "user",
  teamId: "team",
  membershipId: "member",
  grantId: "grant",
};
const id = "ad29b600-b7d8-49f8-af14-cf184e03ed01";
const key = "068a1152-4425-4b98-a840-7b22f49c0001";
const sha = "1".repeat(40);
const time = "2027-01-01T12:05:00Z";

async function connect(options: Partial<McpOptions> = {}, revision?: string) {
  const mcp = createMcp({
    database: env.DB,
    actor: stranger,
    cursorSecret: "test-secret",
    checkDatabase: async () => {},
    ...options,
  });
  return connectMcp(
    (url, init) => mcp.fetch(new Request(url, init)),
    revision === undefined ? {} : { revision },
  );
}

const newKey = () => ({ idempotency_key: crypto.randomUUID() });
const submission = {
  idempotency_key: key,
  repo: "github.com/equipo/proyecto",
  source_ref: "refs/heads/stock",
  source_sha: sha,
  target_ref: "refs/heads/main",
};
const reservation = { idempotency_key: key, attempt_id: id, claim_id: id };
const batch = {
  idempotency_key: key,
  publication_id: id,
  base_sha: sha,
  candidate_sha: "2".repeat(40),
  items: [{ attempt_id: id, claim_id: id }],
};
const report = {
  idempotency_key: key,
  publication_id: id,
  outcome: "accepted",
  evidence: "ancestor",
};

const publication = {
  publication_id: id,
  base_sha: sha,
  candidate_sha: "2".repeat(64),
  attempt_ids: [id],
  outcome: "pending",
  started_at: time,
};
const attempt = {
  implementation_id: id,
  attempt_id: id,
  author_id: "user_1",
  repo: submission.repo,
  source_ref: submission.source_ref,
  source_sha: sha,
  target_ref: submission.target_ref,
  queue: "merge",
  state: "queued",
  first_queued_at: time,
  queued_at: time,
  retry_of: null,
  reason: null,
  expires_at: null,
  publication: null,
};
const page = { items: [attempt, { ...attempt, publication }], next_cursor: null };
const lease = { attempt_id: id, claim_id: id, expires_at: time, policy: "squash" };

/** Valid arguments, a valid result and the errors of each tool in docs/specs/mcp.md. */
const contract: Record<string, { input: JSONObject; data: JSONObject; errors: Array<ErrorCode> }> =
  {
    submit: {
      input: submission,
      data: {
        implementation_id: id,
        attempt_id: id,
        queue: "review",
        state: "queued",
        created: true,
      },
      errors: ["key_reused", "invalid_input", "not_found", "invalid_retry"],
    },
    list: { input: {}, data: page, errors: ["invalid_input", "invalid_cursor"] },
    status: {
      input: { implementation_id: id },
      data: page,
      errors: ["not_found", "invalid_cursor"],
    },
    cancel: {
      input: { idempotency_key: key, attempt_id: id },
      data: { attempt_id: id, state: "cancelled" },
      errors: ["key_reused", "not_found", "invalid_state"],
    },
    claim: {
      input: { idempotency_key: key, attempt_id: id },
      data: lease,
      errors: ["key_reused", "not_found", "unavailable"],
    },
    renew: { input: reservation, data: lease, errors: ["key_reused", "not_found", "claim_lost"] },
    release: {
      input: reservation,
      data: { attempt_id: id, state: "queued" },
      errors: ["key_reused", "not_found", "claim_lost"],
    },
    approve: {
      input: reservation,
      data: {
        attempt_id: id,
        queue: "merge",
        state: "queued",
        repo: submission.repo,
        target_ref: submission.target_ref,
      },
      errors: ["key_reused", "not_found", "invalid_state", "claim_lost"],
    },
    conflict: {
      input: { ...reservation, reason: "merge_conflict" },
      data: { attempt_id: id, state: "conflict" },
      errors: ["key_reused", "not_found", "claim_lost"],
    },
    begin_publish: {
      input: batch,
      data: publication,
      errors: ["key_reused", "claims_not_current", "incompatible_batch", "publication_id_reused"],
    },
    finish_publish: {
      input: report,
      data: { ...publication, outcome: "accepted" },
      errors: ["key_reused", "not_found", "insufficient_evidence", "publication_closed"],
    },
  };
const tools = Object.keys(contract);

describe("discovery", () => {
  it.each(revisions)("publishes the same closed schemas under %s", async (revision) => {
    const client = await connect({}, revision);
    try {
      expect(client.getNegotiatedProtocolVersion()).toBe(revision);
      expect(client.getInstructions()).toContain("merge queue");
      const listed = (await client.listTools()).tools;
      expect(listed.map((tool) => tool.name)).toEqual(["land_status", ...tools]);
      for (const { name, inputSchema, outputSchema } of listed) {
        const expected = contract[name];
        if (expected === undefined || outputSchema === undefined) {
          expect(name).toBe("land_status");
          continue;
        }
        const { input, data, errors } = expected;
        expect(inputSchema).toMatchObject({ type: "object", additionalProperties: false });
        expect(isValid(inputSchema, input), name).toBe(true);
        expect(isValid(inputSchema, { ...input, team_id: "team" }), name).toBe(false);
        // Older revisions wrap a schema whose root is not an object in `{ result }`.
        expect(outputSchema).toMatchObject({ type: "object" });
        expect(outputSchema).not.toHaveProperty("properties.result");
        expect(isValid(outputSchema, { ok: true, data }), name).toBe(true);
        expect(isValid(outputSchema, { ok: true, data: { ...data, claimed_by: id } })).toBe(false);
        expect(isValid(outputSchema, { ok: true, data, error: null })).toBe(false);
        for (const code of errorCodes) {
          const { error } = failure(code);
          const advertised = ["forbidden", "temporarily_unavailable", ...errors].includes(code);
          expect(isValid(outputSchema, { ok: false, error }), `${name} ${code}`).toBe(advertised);
        }
        const detailed = { ...failure("forbidden").error, message: "" };
        expect(isValid(outputSchema, { ok: false, error: detailed }), name).toBe(false);
      }
    } finally {
      await client.close();
    }
  });

  it("describes every tool and argument within the 2 KB some clients read", async () => {
    const client = await connect();
    try {
      expect(client.getInstructions()?.length).toBeLessThanOrEqual(2048);
      for (const tool of (await client.listTools()).tools) {
        expect(tool.description?.length, tool.name).toBeLessThanOrEqual(2048);
        for (const [field, schema] of Object.entries(tool.inputSchema.properties ?? {})) {
          expect(schema, `${tool.name}.${field}`).toHaveProperty("description");
        }
      }
    } finally {
      await client.close();
    }
  });

  it("tells reads from writes and marks what the queue cannot undo", async () => {
    const client = await connect();
    try {
      const listed = (await client.listTools()).tools;
      const named = (hint: "readOnlyHint" | "destructiveHint" | "idempotentHint") =>
        listed.filter((tool) => tool.annotations?.[hint] === true).map((tool) => tool.name);
      expect(named("readOnlyHint")).toEqual(["land_status", "list", "status"]);
      expect(named("destructiveHint")).toEqual(["cancel", "approve", "conflict", "finish_publish"]);
      expect(named("idempotentHint")).toEqual(
        tools.filter((name) => name !== "list" && name !== "status"),
      );
    } finally {
      await client.close();
    }
  });
});

const withoutKey = ({ idempotency_key: _, ...input }: JSONObject = {}) => input;

describe("arguments outside the schema", () => {
  const upper = id.toUpperCase();
  type Invalid = [tool: string, problem: string, input: JSONObject];
  const invalid: Array<Invalid> = [
    ...tools.flatMap((name): Array<Invalid> => [
      [name, "an injected team_id", { ...contract[name]?.input, team_id: "team" }],
      [name, "an unknown field", { ...contract[name]?.input, note: "text" }],
    ]),
    ...tools
      .filter((name) => name !== "list" && name !== "status")
      .flatMap((name): Array<Invalid> => [
        [name, "no key", withoutKey(contract[name]?.input)],
        [name, "an uppercase key", { ...contract[name]?.input, idempotency_key: upper }],
        [
          name,
          "a key that is not v4",
          { ...contract[name]?.input, idempotency_key: id.replace("-49", "-19") },
        ],
      ]),
    ["submit", "a short SHA", { ...submission, source_sha: "1".repeat(39) }],
    ["submit", "a SHA of 41", { ...submission, source_sha: "1".repeat(41) }],
    ["submit", "an uppercase SHA", { ...submission, source_sha: "A".repeat(40) }],
    ["submit", "a long repo", { ...submission, repo: "a".repeat(256) }],
    ["submit", "a long ref", { ...submission, source_ref: "a".repeat(256) }],
    ["submit", "a null retry_of", { ...submission, retry_of: null }],
    ["submit", "an empty retry_of", { ...submission, retry_of: "" }],
    ["list", "limit 0", { limit: 0 }],
    ["list", "limit 101", { limit: 101 }],
    ["list", "a fractional limit", { limit: 1.5 }],
    ["list", "a limit in text", { limit: "10" }],
    ["list", "a null repo", { repo: null }],
    ["list", "an unknown state", { state: "expired" }],
    ["list", "an unknown queue", { queue: "both" }],
    ["list", "a long cursor", { cursor: "a".repeat(1025) }],
    ["status", "an empty ID", { implementation_id: "" }],
    ["status", "a long ID", { implementation_id: "a".repeat(129) }],
    ["status", "limit 101", { implementation_id: id, limit: 101 }],
    ["cancel", "an empty ID", { idempotency_key: key, attempt_id: "" }],
    ["claim", "an ID with symbols", { idempotency_key: key, attempt_id: "a b" }],
    ["renew", "an empty claim", { ...reservation, claim_id: "" }],
    ["release", "no claim", { idempotency_key: key, attempt_id: id }],
    ["conflict", "an open reason", { ...reservation, reason: "tests failed" }],
    ["begin_publish", "no items", { ...batch, items: [] }],
    ["begin_publish", "101 items", { ...batch, items: Array(101).fill(batch.items[0]) }],
    [
      "begin_publish",
      "a team in an item",
      { ...batch, items: [{ ...batch.items[0], team_id: "team" }] },
    ],
    [
      "begin_publish",
      "an empty ID in an item",
      { ...batch, items: [{ attempt_id: id, claim_id: "" }] },
    ],
    ["begin_publish", "an opaque publication_id", { ...batch, publication_id: "release-1" }],
    ["finish_publish", "a pending outcome", { ...report, outcome: "pending" }],
    ["finish_publish", "free text as evidence", { ...report, evidence: "it worked" }],
  ];

  it.each(invalid)("%s rejects %s before running", async (name, _case, input) => {
    const onToolCall = vi.fn();
    const client = await connect({ database: brokenDatabase, onToolCall });
    try {
      const response = await client.callTool({ name, arguments: input });
      expect(response.isError).toBe(true);
      expect(response.structuredContent).toBeUndefined();
      expect(JSON.stringify(response.content)).toContain("Input validation error");
      expect(onToolCall).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it("rejects an unknown tool with a protocol error", async () => {
    const client = await connect();
    try {
      await expect(client.callTool({ name: "merge", arguments: {} })).rejects.toThrow("not found");
    } finally {
      await client.close();
    }
  });
});

const secret = "D1_ERROR: internal query details";
const fail = () => {
  throw new Error(secret);
};
const brokenDatabase = new Proxy(env.DB, { get: () => fail });

describe("internal errors", () => {
  it.each(tools)("%s hides the exception and asks to retry", async (name) => {
    const events: Array<object> = [];
    const client = await connect({
      database: brokenDatabase,
      onToolCall: (event) => events.push(event),
    });
    try {
      const input = contract[name]?.input ?? {};
      const response = await client.callTool({ name, arguments: input });
      expect(JSON.stringify(response)).not.toContain("D1_ERROR");
      expect(await callTool(client, name, input)).toEqual(failure("temporarily_unavailable"));
      expect(events[0]).toEqual({
        tool: name,
        outcome: "temporarily_unavailable",
        durationMs: expect.any(Number),
        rows: 0,
      });
      expect(JSON.stringify(events)).not.toContain("D1_ERROR");
    } finally {
      await client.close();
    }
  });

  it("keeps the database error out of the diagnostic", async () => {
    const client = await connect({ checkDatabase: async () => fail() });
    try {
      const result = await client.callTool({ name: "land_status" });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: "Database unavailable" }]);
    } finally {
      await client.close();
    }
  });

  it("returns an applied write even if the observer fails", async () => {
    const actor = await joinTeam(await createTeam());
    const attemptId = await queueAttempt(actor);
    const client = await connect({ actor, onToolCall: fail });
    try {
      const input = { idempotency_key: crypto.randomUUID(), attempt_id: attemptId };
      expect(await callTool(client, "claim", input)).toMatchObject({ ok: true });
    } finally {
      await client.close();
    }
  });

  it("returns a queued change even if nobody hears about it", async () => {
    const actor = await joinTeam(await createTeam());
    const client = await connect({ actor, onQueued: fail });
    try {
      expect(await callTool(client, "submit", submission)).toMatchObject({
        data: { created: true },
      });
    } finally {
      await client.close();
    }
  });
});

it("tells that a change is queued once, and not for a version that was already there", async () => {
  const actor = await joinTeam(await createTeam());
  const onQueued = vi.fn();
  const client = await connect({ actor, onQueued });
  try {
    const again = { ...submission, idempotency_key: crypto.randomUUID() };
    expect(await callTool(client, "submit", submission)).toMatchObject({ data: { created: true } });
    expect(await callTool(client, "submit", again)).toMatchObject({ data: { created: false } });
    expect(await callTool(client, "submit", { ...again, repo: "proyecto" })).toMatchObject({
      ok: false,
    });
    const { repo, target_ref } = submission;
    expect(onQueued.mock.calls).toEqual([[{ queue: "merge", repo, target_ref }]]);
  } finally {
    await client.close();
  }
});

it("tells when a change waits for a review and when its approval queues it", async () => {
  const actor = await joinAsAdmin(await createTeam());
  await reviewChangesOf(actor);
  const onQueued = vi.fn();
  const client = await connect({ actor, onQueued });
  try {
    const submitted = await callTool(client, "submit", submission);
    expect(submitted).toMatchObject({ data: { queue: "review", created: true } });
    const attempt = { attempt_id: submitted.ok ? String(submitted.data["attempt_id"]) : "" };
    const claimed = await callTool(client, "claim", { ...newKey(), ...attempt });
    const claim = { claim_id: claimed.ok ? String(claimed.data["claim_id"]) : "" };
    expect(await callTool(client, "approve", { ...newKey(), ...attempt, claim_id: id })).toEqual(
      failure("claim_lost"),
    );
    expect(await callTool(client, "approve", { ...newKey(), ...attempt, ...claim })).toMatchObject({
      data: { queue: "merge" },
    });
    const { repo, target_ref } = submission;
    expect(onQueued.mock.calls).toEqual([
      [{ queue: "review", repo, target_ref }],
      [{ queue: "merge", repo, target_ref }],
    ]);
  } finally {
    await client.close();
  }
});

it("reports only the tool, the public code, the duration and the rows", async () => {
  const actor = await joinTeam(await createTeam());
  const attemptId = await queueAttempt(actor);
  const events: Array<object> = [];
  const client = await connect({ actor, onToolCall: (event) => events.push(event) });
  const durationMs = expect.any(Number);
  try {
    await callTool(client, "claim", { idempotency_key: key, attempt_id: attemptId });
    await callTool(client, "claim", { idempotency_key: key, attempt_id: id });
    expect(events).toEqual([
      { tool: "claim", outcome: "ok", durationMs, rows: 1 },
      { tool: "claim", outcome: "key_reused", durationMs, rows: 0 },
    ]);
  } finally {
    await client.close();
  }
});
