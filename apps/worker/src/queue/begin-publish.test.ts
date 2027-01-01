import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import {
  beforeWrite,
  claimAttempt,
  claimAttempts,
  holdClaim,
  inOneSecond,
  newSha,
  queueAttempt,
  readAttempt,
  readPublication,
  readReceipts,
  setClaimExpiry,
  withTrigger,
} from "../../test/queue-fixture";
import type { Claimed } from "../../test/queue-fixture";
import {
  connect,
  createTeam,
  joinAsAdmin,
  joinTeam,
  removeMember,
  revokeConnection,
} from "../../test/team-fixture";
import type { Actor } from "../auth/actor";
import type { AttemptTable } from "../db/schema";
import { beginPublish } from "./begin-publish";
import type { BeginPublishInput } from "./begin-publish";
import { cancel } from "./cancel";
import { claim } from "./claim";
import { finishPublish } from "./finish-publish";
import { release } from "./release";
import { renew } from "./renew";
import { failure } from "./result";

function newRequest(
  items: Array<Claimed>,
  values: Partial<BeginPublishInput> = {},
): BeginPublishInput {
  return {
    idempotency_key: crypto.randomUUID(),
    publication_id: crypto.randomUUID(),
    base_sha: newSha(),
    candidate_sha: newSha(),
    items,
    ...values,
  };
}

async function holdBatch(holder: Actor, size: number) {
  const attemptIds = await Promise.all(Array.from({ length: size }, () => queueAttempt(holder)));
  return claimAttempts(holder, attemptIds);
}

const readItems = (teamId: string, items: Array<Claimed>) =>
  Promise.all(items.map((item) => readAttempt(teamId, item.attempt_id)));

const cancelItem = (author: Actor, item: Claimed) =>
  cancel(env.DB, author, { idempotency_key: crypto.randomUUID(), attempt_id: item.attempt_id });

/** Nothing of the batch was written: no publication, no changed attempt, no successful receipt. */
async function expectUntouched(
  { teamId }: Actor,
  { items, publication_id: publicationId }: BeginPublishInput,
  rows: Array<AttemptTable | null>,
) {
  expect(await readPublication(teamId, publicationId)).toBeNull();
  expect(await readItems(teamId, items)).toEqual(rows);
  expect(await readReceipts(teamId, "begin_publish")).not.toContain(true);
}

it.each([1, 3, 100])("authorizes a batch of %i in the order of the candidate", async (size) => {
  const holder = await joinTeam(await createTeam("preserve"));
  const items = (await holdBatch(holder, size)).toReversed();
  const before = await readItems(holder.teamId, items);
  const request = newRequest(items);
  const result = await beginPublish(env.DB, holder, request);
  expect(result).toEqual({
    ok: true,
    data: {
      publication_id: request.publication_id,
      base_sha: request.base_sha,
      candidate_sha: request.candidate_sha,
      attempt_ids: items.map((item) => item.attempt_id),
      outcome: "pending",
      started_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
    },
  });

  const publication = await readPublication(holder.teamId, request.publication_id);
  expect(JSON.parse(publication?.items_json ?? "")).toEqual(items);
  expect(publication).toMatchObject({
    repo: "github.com/equipo/proyecto",
    target_ref: "refs/heads/main",
    policy: "preserve",
    started_by_grant_id: holder.grantId,
    outcome: "pending",
  });
  expect(await readItems(holder.teamId, items)).toEqual(
    before.map((row) => ({
      ...row,
      state: "publishing",
      publication_id: request.publication_id,
      claim_id: null,
      claimed_by_grant_id: null,
      expires_at: null,
      policy: null,
      execution_id: publication?.execution_id,
    })),
  );
});

it.each<{ name: string; spoil: (holder: Actor, item: Claimed) => Promise<Claimed> }>([
  {
    name: "expired",
    spoil: async (holder, item) => {
      await setClaimExpiry(holder.teamId, item.attempt_id, 0);
      return item;
    },
  },
  {
    name: "replaced by the same connection",
    spoil: async (holder, item) => {
      await setClaimExpiry(holder.teamId, item.attempt_id, 0);
      await claimAttempt(holder, item.attempt_id);
      return item;
    },
  },
  {
    name: "of another connection of the user",
    spoil: async (holder) => holdClaim(await connect(holder)),
  },
  {
    name: "cancelled",
    spoil: async (holder, item) => {
      await cancelItem(holder, item);
      return item;
    },
  },
  {
    name: "of another team",
    spoil: async () => holdClaim(await joinTeam(await createTeam())),
  },
  {
    name: "unknown",
    spoil: async () => ({ attempt_id: crypto.randomUUID(), claim_id: crypto.randomUUID() }),
  },
])("changes nothing when claim 50 of 100 is $name", async ({ spoil }) => {
  const holder = await joinTeam(await createTeam());
  const middle = await spoil(holder, await holdClaim(holder));
  const items = [...(await holdBatch(holder, 49)), middle, ...(await holdBatch(holder, 50))];
  const before = await readItems(holder.teamId, items);
  const request = newRequest(items);
  expect(await beginPublish(env.DB, holder, request)).toEqual(failure("claims_not_current"));
  await expectUntouched(holder, request, before);
});

it("authorizes none of a batch with a change that is still in review", async () => {
  const holder = await joinAsAdmin(await createTeam());
  const items = [...(await holdBatch(holder, 2)), await holdClaim(holder, { queue: "review" })];
  const rows = await readItems(holder.teamId, items);
  const request = newRequest(items);
  expect(await beginPublish(env.DB, holder, request)).toEqual(failure("claims_not_current"));
  await expectUntouched(holder, request, rows);
});

it("accepts the last second of a claim and rejects the exact second of its expiry", async () => {
  const holder = await joinTeam(await createTeam());
  const results = await inOneSecond(async () => {
    const [current, last] = [await holdClaim(holder), await holdClaim(holder)];
    const [other, expired] = [await holdClaim(holder), await holdClaim(holder)];
    await setClaimExpiry(holder.teamId, last.attempt_id, 1);
    await setClaimExpiry(holder.teamId, expired.attempt_id, 0);
    return [
      await beginPublish(env.DB, holder, newRequest([current, last])),
      await beginPublish(env.DB, holder, newRequest([other, expired])),
    ];
  });
  expect(results[0]?.ok).toBe(true);
  expect(results[1]).toEqual(failure("claims_not_current"));
});

it.each<{ name: string; values?: Partial<AttemptTable>; request?: Partial<BeginPublishInput> }>([
  { name: "two repositories", values: { repo: "github.com/equipo/otro" } },
  { name: "two targets", values: { target_ref: "refs/heads/next" } },
  { name: "source SHAs of two lengths", values: { source_sha: newSha().padEnd(64, "0") } },
  {
    name: "one source shorter than the rest",
    values: { source_sha: newSha().padEnd(64, "0") },
    request: { base_sha: newSha().padEnd(64, "0"), candidate_sha: newSha().padEnd(64, "0") },
  },
  { name: "a base of another length", request: { base_sha: newSha().padEnd(64, "0") } },
  { name: "a candidate of another length", request: { candidate_sha: newSha().padEnd(64, "0") } },
  {
    name: "a candidate equal to its base",
    request: { base_sha: "a".repeat(40), candidate_sha: "a".repeat(40) },
  },
])("rejects a batch with $name and keeps its claims", async ({ values, request: change }) => {
  const holder = await joinTeam(await createTeam());
  const items = [await holdClaim(holder), await holdClaim(holder, values)];
  const before = await readItems(holder.teamId, items);
  const request = newRequest(items, change);
  expect(await beginPublish(env.DB, holder, request)).toEqual(failure("incompatible_batch"));
  await expectUntouched(holder, request, before);
});

it("rejects a batch claimed under two policies and keeps both claims", async () => {
  const holder = await joinTeam(await createTeam("squash"));
  const squash = await holdClaim(holder);
  await env.DB.prepare("update organization set policy = 'preserve' where id = ?")
    .bind(holder.teamId)
    .run();
  const preserve = await holdClaim(holder);
  const before = await readItems(holder.teamId, [squash, preserve]);
  expect(before.map((row) => row?.policy)).toEqual(["squash", "preserve"]);
  const request = newRequest([squash, preserve]);
  expect(await beginPublish(env.DB, holder, request)).toEqual(failure("incompatible_batch"));
  await expectUntouched(holder, request, before);
});

it("rejects a repeated attempt", async () => {
  const holder = await joinTeam(await createTeam());
  const [first, second] = [await holdClaim(holder), await holdClaim(holder)];
  const before = await readItems(holder.teamId, [first, second, first]);
  const repeated = newRequest([first, second, first]);
  expect(await beginPublish(env.DB, holder, repeated)).toEqual(failure("incompatible_batch"));
  await expectUntouched(holder, repeated, before);
  const stale = newRequest([first, second, { ...first, claim_id: crypto.randomUUID() }]);
  expect(await beginPublish(env.DB, holder, stale)).toEqual(failure("claims_not_current"));
  await expectUntouched(holder, stale, before);
});

it("reverts a batch of 101 that got past the schema", async () => {
  const holder = await joinTeam(await createTeam());
  const items = await holdBatch(holder, 101);
  const before = await readItems(holder.teamId, items);
  const request = newRequest(items);
  await expect(beginPublish(env.DB, holder, request)).rejects.toThrow("CHECK constraint failed");
  await expectUntouched(holder, request, before);
});

it("never adds attempts to a publication that already exists", async () => {
  const holder = await joinTeam(await createTeam());
  const [first, second] = [await holdClaim(holder), await holdClaim(holder)];
  const original = newRequest([first]);
  await beginPublish(env.DB, holder, original);
  const publication = await readPublication(holder.teamId, original.publication_id);
  const before = await readAttempt(holder.teamId, second.attempt_id);
  const { publication_id } = original;

  const requests = [
    newRequest([second], { publication_id }),
    // The same content with another key, and stale claims, which are checked later.
    { ...original, idempotency_key: crypto.randomUUID() },
    newRequest([{ ...second, claim_id: crypto.randomUUID() }], { publication_id }),
  ];
  for (const request of requests) {
    expect(await beginPublish(env.DB, holder, request)).toEqual(failure("publication_id_reused"));
  }
  await finishPublish(env.DB, holder, {
    idempotency_key: crypto.randomUUID(),
    publication_id,
    outcome: "rejected",
    evidence: "push_rejected",
  });
  expect(await beginPublish(env.DB, holder, newRequest([second], { publication_id }))).toEqual(
    failure("publication_id_reused"),
  );
  expect(await readAttempt(holder.teamId, second.attempt_id)).toEqual(before);
  expect((await readPublication(holder.teamId, publication_id))?.items_json).toBe(
    publication?.items_json,
  );
});

it("lets two teams use the same publication ID", async () => {
  const [first, second] = [await joinTeam(await createTeam()), await joinTeam(await createTeam())];
  const request = newRequest([await holdClaim(first)]);
  const { publication_id } = request;
  expect((await beginPublish(env.DB, first, request)).ok).toBe(true);
  const own = newRequest([await holdClaim(second)], { publication_id });
  expect((await beginPublish(env.DB, second, own)).ok).toBe(true);
  expect((await readPublication(first.teamId, publication_id))?.candidate_sha).toBe(
    request.candidate_sha,
  );
});

/** Hold A, B and C. The candidate contains the three of them. */
async function holdThree(holder: Actor) {
  const [a, b] = [await holdClaim(holder), await holdClaim(holder)];
  return { b, request: newRequest([a, b, await holdClaim(holder)]) };
}

const readStates = async ({ teamId }: Actor, { items }: BeginPublishInput) =>
  (await readItems(teamId, items)).map((row) => row?.state);

it("authorizes none of A, B and C when B was cancelled first", async () => {
  const holder = await joinTeam(await createTeam());
  const { b, request } = await holdThree(holder);
  expect((await cancelItem(holder, b)).ok).toBe(true);
  const before = await readItems(holder.teamId, request.items);
  expect(await beginPublish(env.DB, holder, request)).toEqual(failure("claims_not_current"));
  await expectUntouched(holder, request, before);
});

it("keeps A, B and C when B is cancelled after the authorization", async () => {
  const holder = await joinTeam(await createTeam());
  const { b, request } = await holdThree(holder);
  expect((await beginPublish(env.DB, holder, request)).ok).toBe(true);
  expect(await cancelItem(holder, b)).toEqual(failure("invalid_state"));
  expect(await readStates(holder, request)).toEqual(["publishing", "publishing", "publishing"]);
});

it("authorizes none when B is cancelled between the read and the write", async () => {
  const holder = await joinTeam(await createTeam());
  const { b, request } = await holdThree(holder);
  const database = beforeWrite(() => cancelItem(holder, b));
  expect(await beginPublish(database, holder, request)).toEqual(failure("claims_not_current"));
  expect(await readStates(holder, request)).toEqual(["claimed", "cancelled", "claimed"]);
});

it("gives a shared attempt to only one of two concurrent batches", async () => {
  const holder = await joinTeam(await createTeam());
  const [first, shared] = [await holdClaim(holder), await holdClaim(holder)];
  const last = await holdClaim(holder);
  const requests = [newRequest([first, shared]), newRequest([shared, last])];
  const results = await Promise.all(
    requests.map((request) => beginPublish(env.DB, holder, request)),
  );
  expect(results.filter((result) => result.ok)).toHaveLength(1);
  expect(results).toContainEqual(failure("claims_not_current"));
  const won = requests[results.findIndex((result) => result.ok)];
  const rows = await readItems(holder.teamId, [first, shared, last]);
  expect(rows.filter((row) => row?.publication_id === won?.publication_id)).toHaveLength(2);
  expect(rows.filter((row) => row?.state === "claimed")).toHaveLength(1);
});

it("ends the claims, so their holder can no longer use them", async () => {
  const holder = await joinTeam(await createTeam());
  const claimed = await holdClaim(holder);
  await beginPublish(env.DB, holder, newRequest([claimed]));
  const row = await readAttempt(holder.teamId, claimed.attempt_id);
  expect(await renew(env.DB, holder, { idempotency_key: crypto.randomUUID(), ...claimed })).toEqual(
    failure("claim_lost"),
  );
  expect(
    await release(env.DB, holder, { idempotency_key: crypto.randomUUID(), ...claimed }),
  ).toEqual(failure("claim_lost"));
  expect(
    await claim(env.DB, holder, {
      idempotency_key: crypto.randomUUID(),
      attempt_id: claimed.attempt_id,
    }),
  ).toEqual(failure("unavailable"));
  expect(await beginPublish(env.DB, holder, newRequest([claimed]))).toEqual(
    failure("claims_not_current"),
  );
  expect(await readAttempt(holder.teamId, claimed.attempt_id)).toEqual(row);
});

it("replays the first result after the publication ended", async () => {
  const holder = await joinTeam(await createTeam());
  const request = newRequest(await holdBatch(holder, 2));
  const original = await beginPublish(env.DB, holder, request);
  await finishPublish(env.DB, holder, {
    idempotency_key: crypto.randomUUID(),
    publication_id: request.publication_id,
    outcome: "rejected",
    evidence: "push_rejected",
  });
  const rows = await readItems(holder.teamId, request.items);
  expect(await beginPublish(env.DB, holder, request)).toEqual(original);
  expect(await readItems(holder.teamId, request.items)).toEqual(rows);
  // The order of the batch is part of the candidate.
  const reordered = { ...request, items: request.items.toReversed() };
  expect(await beginPublish(env.DB, holder, reordered)).toEqual(failure("key_reused"));
});

it("creates one publication for two concurrent requests with the same key", async () => {
  const holder = await joinTeam(await createTeam());
  const request = newRequest(await holdBatch(holder, 3));
  let winner: unknown;
  const database = beforeWrite(async () => {
    winner = await beginPublish(env.DB, holder, request);
  });
  expect(await beginPublish(database, holder, request)).toEqual(winner);
  expect(winner).toMatchObject({ ok: true });
  expect(await readReceipts(holder.teamId, "begin_publish")).toHaveLength(1);
});

it("reverts a batch whose key was used for another one after it read the receipt", async () => {
  const holder = await joinTeam(await createTeam());
  const [mine, theirs] = [await holdClaim(holder), await holdClaim(holder)];
  const request = newRequest([mine]);
  const before = await readAttempt(holder.teamId, mine.attempt_id);
  const winner = newRequest([theirs], { idempotency_key: request.idempotency_key });
  const database = beforeWrite(() => beginPublish(env.DB, holder, winner));
  expect(await beginPublish(database, holder, request)).toEqual(failure("key_reused"));
  expect(await readPublication(holder.teamId, request.publication_id)).toBeNull();
  expect(await readAttempt(holder.teamId, mine.attempt_id)).toEqual(before);
});

it.each([
  { name: "member", revoke: removeMember },
  { name: "connection", revoke: revokeConnection },
])("denies a $name removed before or during the request", async ({ revoke }) => {
  const holder = await joinTeam(await createTeam());
  const request = newRequest(await holdBatch(holder, 2));
  const before = await readItems(holder.teamId, request.items);
  const database = beforeWrite(() => revoke(holder));
  expect(await beginPublish(database, holder, request)).toEqual(failure("forbidden"));
  expect(await beginPublish(env.DB, holder, request)).toEqual(failure("forbidden"));
  await expectUntouched(holder, request, before);
});

it.each<{ name: string; event: string; change: (item: Claimed, other: Claimed) => string }>([
  {
    name: "an attempt leaves the batch after it was authorized",
    event: "after insert on publication",
    change: ({ attempt_id }) =>
      `update attempt set state = 'cancelled', claim_id = null, claimed_by_grant_id = null,
         expires_at = null, policy = null, ended_at = unixepoch() where attempt_id = '${attempt_id}'`,
  },
  {
    name: "a claim changes hands after it was authorized",
    event: "after insert on publication",
    change: ({ attempt_id }) =>
      `update attempt set claim_id = 'another' where attempt_id = '${attempt_id}'`,
  },
  {
    name: "an attempt disappears after it was authorized",
    event: "after insert on publication",
    change: ({ attempt_id }) => `delete from attempt where attempt_id = '${attempt_id}'`,
  },
  {
    name: "a linked attempt returns to the queue",
    event: "after update of state on attempt when new.state = 'publishing'",
    change: ({ attempt_id }) =>
      `update attempt set state = 'queued', publication_id = null
         where attempt_id = '${attempt_id}'`,
  },
  {
    name: "a foreign attempt joins the publication",
    event: "after update of state on attempt when new.state = 'publishing'",
    change: (_, { attempt_id }) =>
      `update attempt set state = 'publishing', publication_id = new.publication_id,
         execution_id = new.execution_id, claim_id = null, claimed_by_grant_id = null,
         expires_at = null, policy = null where attempt_id = '${attempt_id}'`,
  },
  {
    name: "a foreign attempt takes the place of another",
    event: "after update of state on attempt when new.state = 'publishing'",
    change: ({ attempt_id }, other) =>
      `update attempt set state = 'queued', publication_id = null
         where attempt_id = '${attempt_id}';
       update attempt set state = 'publishing', publication_id = new.publication_id,
         execution_id = new.execution_id, claim_id = null, claimed_by_grant_id = null,
         expires_at = null, policy = null where attempt_id = '${other.attempt_id}'`,
  },
  {
    name: "the recorded candidate changes its order",
    event: "after insert on publication",
    change: () =>
      `update publication set items_json = (
         select json_group_array(json(value) order by key desc) from json_each(new.items_json)
       ) where publication_id = new.publication_id`,
  },
])("reverts all 100 when $name", async ({ event, change }) => {
  const holder = await joinTeam(await createTeam());
  const [middle, other] = [await holdClaim(holder), await holdClaim(holder)];
  const items = [...(await holdBatch(holder, 49)), middle, ...(await holdBatch(holder, 50))];
  const before = await readItems(holder.teamId, [...items, other]);
  const request = newRequest(items);
  await withTrigger(event, change(middle, other), () =>
    expect(beginPublish(env.DB, holder, request)).rejects.toThrow("CHECK constraint failed"),
  );
  expect(await readPublication(holder.teamId, request.publication_id)).toBeNull();
  expect(await readItems(holder.teamId, [...items, other])).toEqual(before);
  expect(await readReceipts(holder.teamId, "begin_publish")).toEqual([]);
  // Nothing was recorded, so the same request works once the cause is gone.
  expect((await beginPublish(env.DB, holder, request)).ok).toBe(true);
});

it("does not look at the clock again after authorizing the batch", async () => {
  const holder = await joinTeam(await createTeam());
  const request = newRequest(await holdBatch(holder, 3));
  const result = await withTrigger(
    "after insert on publication",
    `update attempt set expires_at = unixepoch() where team_id = new.team_id`,
    () => beginPublish(env.DB, holder, request),
  );
  expect(result.ok).toBe(true);
  expect(await readStates(holder, request)).toEqual(["publishing", "publishing", "publishing"]);
});
