import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { createTeam, joinTeam, removeMember, revokeConnection } from "../../test/team-fixture";
import {
  claimAttempts,
  publishAttempts,
  queueAttempt,
  readPublication,
  setClaimExpiry,
} from "../../test/queue-fixture";
import type { Actor } from "../auth/actor";
import type { AttemptState } from "../db/schema";
import type { Attempt } from "./attempt";
import { list } from "./list";
import type { ListInput } from "./list";
import { failure } from "./result";
import { status } from "./status";

const secret = "a secret only the Worker knows";
const read = (actor: Actor, input: ListInput = {}) => list(env.DB, actor, input, secret);

async function readOne(actor: Actor, input: ListInput = {}) {
  const page = await read(actor, input);
  if (!page.ok) {
    throw new Error(page.error.code);
  }
  return page.data;
}

const ids = (items: Array<Attempt>) => items.map((attempt) => attempt.attempt_id);

/** Follow the cursors to the end and return the items of each page. */
async function walk(actor: Actor, input: ListInput) {
  const pages: Array<Array<Attempt>> = [];
  let cursor: string | null | undefined;
  while (cursor !== null) {
    const page = await readOne(actor, { ...input, cursor });
    pages.push(page.items);
    cursor = page.next_cursor;
  }
  return pages;
}

async function cursorOf(actor: Actor, input: ListInput) {
  const { next_cursor: cursor } = await readOne(actor, { ...input, limit: 1 });
  if (cursor === null) {
    throw new Error("Expected another page");
  }
  return cursor;
}

const closed = (state: AttemptState) => ({ state, ended_at: 1_790_000_000 });

it("shows a queued attempt with every public field and nothing else", async () => {
  const author = await joinTeam(await createTeam());
  const values = {
    attempt_id: crypto.randomUUID(),
    implementation_id: crypto.randomUUID(),
    source_sha: "1".repeat(40),
    first_queued_at: 1_798_761_600,
    queued_at: 1_798_761_601,
  };
  await queueAttempt(author, values);
  expect(await read(author)).toEqual({
    ok: true,
    data: {
      items: [
        {
          implementation_id: values.implementation_id,
          attempt_id: values.attempt_id,
          author_id: author.userId,
          repo: "github.com/equipo/proyecto",
          source_ref: "refs/heads/cambio",
          source_sha: values.source_sha,
          target_ref: "refs/heads/main",
          queue: "merge",
          state: "queued",
          first_queued_at: "2027-01-01T00:00:00Z",
          queued_at: "2027-01-01T00:00:01Z",
          retry_of: null,
          reason: null,
          expires_at: null,
          publication: null,
        },
      ],
      next_cursor: null,
    },
  });
});

it("shows the reason, expiry and publication only in their states", async () => {
  const author = await joinTeam(await createTeam());
  const [claimed, publishing, integrated] = [
    await queueAttempt(author),
    await queueAttempt(author),
    await queueAttempt(author),
  ];
  const [pair] = await claimAttempts(author, [claimed]);
  const pending = await publishAttempts(author, [publishing], false);
  const accepted = await publishAttempts(author, [integrated], true);
  await queueAttempt(author, { ...closed("conflict"), reason: "missing_commit" });

  const withClaim = await readOne(author, { state: "claimed" });
  expect(withClaim.items).toMatchObject([{ reason: null, publication: null }]);
  expect(withClaim.items[0]?.expires_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  expect(JSON.stringify(withClaim)).not.toContain(pair?.claim_id);
  expect(JSON.stringify(withClaim)).not.toContain(author.grantId);

  const row = await readPublication(author.teamId, pending);
  expect((await readOne(author, { state: "publishing" })).items).toMatchObject([
    {
      reason: null,
      expires_at: null,
      publication: {
        publication_id: pending,
        base_sha: row?.base_sha,
        candidate_sha: row?.candidate_sha,
        attempt_ids: [publishing],
        outcome: "pending",
        started_at: expect.stringMatching(/Z$/),
      },
    },
  ]);
  expect((await readOne(author, { state: "integrated" })).items).toMatchObject([
    { state: "integrated", publication: { publication_id: accepted, outcome: "accepted" } },
  ]);
  expect((await readOne(author, { state: "conflict" })).items).toMatchObject([
    { reason: "missing_commit", expires_at: null, publication: null },
  ]);
});

it("filters by effective state and returns the available attempts by default", async () => {
  const author = await joinTeam(await createTeam());
  const queued = await queueAttempt(author, { first_queued_at: 1 });
  const [active, expired] = [
    await queueAttempt(author, { first_queued_at: 2 }),
    await queueAttempt(author, { first_queued_at: 3 }),
  ];
  await claimAttempts(author, [active, expired]);
  await setClaimExpiry(author.teamId, expired, 0);
  const cancelled = await queueAttempt(author, closed("cancelled"));

  const available = await readOne(author);
  expect(ids(available.items)).toEqual([queued, expired]);
  expect(available.items[1]).toMatchObject({ state: "queued", expires_at: null });
  expect(await readOne(author, { state: "queued" })).toEqual(available);
  expect(ids((await readOne(author, { state: "claimed" })).items)).toEqual([active]);
  expect(ids((await readOne(author, { state: "cancelled" })).items)).toEqual([cancelled]);
  expect((await readOne(author, { state: "integrated" })).items).toEqual([]);
});

it("reads each queue apart, and the merge queue by default", async () => {
  const author = await joinTeam(await createTeam());
  const merge = await queueAttempt(author, { first_queued_at: 2 });
  const review = await queueAttempt(author, { first_queued_at: 1, queue: "review" });
  const returned = await queueAttempt(author, {
    ...closed("conflict"),
    reason: "changes_requested",
    queue: "review",
  });
  const read = async (input: ListInput) => ids((await readOne(author, input)).items);
  expect(await read({})).toEqual([merge]);
  expect(await read({ queue: "merge" })).toEqual([merge]);
  expect(await read({ queue: "review" })).toEqual([review]);
  expect(await read({ queue: "review", target_ref: "refs/heads/main" })).toEqual([review]);
  expect(await read({ state: "conflict" })).toEqual([]);
  expect(await read({ state: "conflict", queue: "review" })).toEqual([returned]);
});

it("filters by repository and target independently", async () => {
  const author = await joinTeam(await createTeam());
  const other = { repo: "github.com/equipo/otro", target_ref: "refs/heads/estable" };
  const first = await queueAttempt(author, { first_queued_at: 1 });
  const second = await queueAttempt(author, { first_queued_at: 2, repo: other.repo });
  const third = await queueAttempt(author, { first_queued_at: 3, target_ref: other.target_ref });
  const fourth = await queueAttempt(author, { first_queued_at: 4, ...other });
  const read = async (input: ListInput) => ids((await readOne(author, input)).items);
  expect(await read({})).toEqual([first, second, third, fourth]);
  expect(await read({ repo: other.repo })).toEqual([second, fourth]);
  expect(await read({ target_ref: other.target_ref })).toEqual([third, fourth]);
  expect(await read(other)).toEqual([fourth]);
});

it("walks every page of its team in order, without gaps or duplicates", async () => {
  const author = await joinTeam(await createTeam());
  const stranger = await joinTeam(await createTeam());
  // Two corrections and nine first attempts, several of them in the same second.
  const corrections: Array<string> = [];
  for (const queuedAt of [300, 300]) {
    const previous = await queueAttempt(author, {
      ...closed("conflict"),
      reason: "merge_conflict",
    });
    corrections.push(
      await queueAttempt(author, {
        retry_of: previous,
        attempt_number: 2,
        first_queued_at: queuedAt,
      }),
    );
  }
  const ordinary: Array<[number, string]> = [];
  for (const queuedAt of [200, 100, 100, 200, 100, 200, 100, 200, 200]) {
    const attemptId = await queueAttempt(author, { first_queued_at: queuedAt });
    ordinary.push([queuedAt, attemptId]);
    await queueAttempt(stranger, { first_queued_at: queuedAt });
  }
  ordinary.sort(([a, idA], [b, idB]) => a - b || (idA < idB ? -1 : 1));
  const expected = [...corrections.toSorted(), ...ordinary.map(([, attemptId]) => attemptId)];

  const filters = { repo: "github.com/equipo/proyecto", target_ref: "refs/heads/main" };
  for (const limit of [1, 2, 3, 10, 11, 100]) {
    for (const input of [{ limit }, { limit, ...filters }]) {
      const pages = await walk(author, input);
      expect(ids(pages.flat())).toEqual(expected);
      expect(pages).toHaveLength(Math.ceil(expected.length / limit));
    }
  }
});

it("returns 25 attempts by default and accepts another size on the next page", async () => {
  const author = await joinTeam(await createTeam());
  const attemptIds = [];
  for (let index = 0; index < 27; index++) {
    attemptIds.push(await queueAttempt(author, { first_queued_at: index }));
  }
  const first = await readOne(author);
  expect(ids(first.items)).toEqual(attemptIds.slice(0, 25));
  const second = await readOne(author, { limit: 100, cursor: first.next_cursor ?? "" });
  expect(ids(second.items)).toEqual(attemptIds.slice(25));
  expect(second.next_cursor).toBeNull();
});

it("recovers a publication spread over several pages", async () => {
  const integrator = await joinTeam(await createTeam());
  const attemptIds = await Promise.all(
    [5, 1, 4, 2, 3].map((queuedAt) => queueAttempt(integrator, { first_queued_at: queuedAt })),
  );
  const other = await queueAttempt(integrator, { first_queued_at: 3 });
  const publicationId = await publishAttempts(integrator, attemptIds, false);
  await publishAttempts(integrator, [other], false);
  const pages = await walk(await joinTeam(integrator.teamId), { state: "publishing", limit: 2 });
  expect(pages).toHaveLength(3);
  const members = pages
    .flat()
    .filter((attempt) => attempt.publication?.publication_id === publicationId);
  expect(ids(members).toSorted()).toEqual(attemptIds.toSorted());
  // Every row carries the whole candidate in its order.
  for (const { publication } of members) {
    expect(publication?.attempt_ids).toEqual(attemptIds);
  }
});

it("rejects a cursor from another team, operation, filter or text", async () => {
  const author = await joinTeam(await createTeam());
  const stranger = await joinTeam(await createTeam());
  for (const actor of [author, author, stranger, stranger]) {
    await queueAttempt(actor);
  }
  const cursor = await cursorOf(author, {});
  const rejected = failure("invalid_cursor");
  expect(await read(stranger, { cursor })).toEqual(rejected);
  expect(await read(author, { cursor, state: "claimed" })).toEqual(rejected);
  expect(await read(author, { cursor, queue: "review" })).toEqual(rejected);
  expect(await read(author, { cursor, repo: "github.com/equipo/proyecto" })).toEqual(rejected);
  expect(await read(author, { cursor, target_ref: "refs/heads/main" })).toEqual(rejected);
  expect(await read(author, { cursor: `${cursor.slice(1)}A` })).toEqual(rejected);
  expect(await read(author, { cursor: "" })).toEqual(rejected);
  const foreign = await status(
    env.DB,
    author,
    { implementation_id: crypto.randomUUID(), cursor },
    secret,
  );
  expect(foreign).toEqual(rejected);
});

it.each([
  { limit: 0 },
  { limit: 101 },
  { limit: 1.5 },
  { limit: Number.NaN },
  { repo: "github.com/Equipo/Proyecto" },
  { target_ref: "main" },
])("rejects %j", async (input) => {
  const author = await joinTeam(await createTeam());
  expect(await read(author, input)).toEqual(failure("invalid_input"));
});

it("denies a removed member and a revoked connection, also with a valid cursor", async () => {
  const author = await joinTeam(await createTeam());
  const other = await joinTeam(author.teamId);
  await queueAttempt(author);
  await queueAttempt(author);
  const cursor = await cursorOf(author, {});
  await removeMember(author);
  await revokeConnection(other);
  expect(await read(author)).toEqual(failure("forbidden"));
  expect(await read(author, { cursor })).toEqual(failure("forbidden"));
  expect(await read(other, { cursor })).toEqual(failure("forbidden"));
});
