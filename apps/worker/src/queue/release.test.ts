import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import {
  beforeWrite,
  claimAttempt,
  holdClaim,
  inOneSecond,
  queueAttempt,
  readAttempt,
  setClaimExpiry,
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
import { release } from "./release";
import { failure } from "./result";

const giveBack = (
  actor: Actor,
  pair: Claimed,
  key: string = crypto.randomUUID(),
  database = env.DB,
) => release(database, actor, { idempotency_key: key, ...pair });

it("returns the attempt to the queue with its original dates", async () => {
  const holder = await joinTeam(await createTeam());
  const attemptId = await queueAttempt(holder, { first_queued_at: 1000, queued_at: 2000 });
  const queued = await readAttempt(holder.teamId, attemptId);
  const pair = await claimAttempt(holder, attemptId);
  const result = await giveBack(holder, pair);
  expect(result).toEqual({ ok: true, data: { attempt_id: attemptId, state: "queued" } });
  // The whole row is the one that was queued, except for who wrote it last.
  expect(await readAttempt(holder.teamId, attemptId)).toEqual({
    ...queued,
    execution_id: expect.any(String),
  });
});

it("returns a change in review to the review queue", async () => {
  const reviewer = await joinAsAdmin(await createTeam());
  const pair = await holdClaim(reviewer, { queue: "review" });
  await giveBack(reviewer, pair);
  expect(await readAttempt(reviewer.teamId, pair.attempt_id)).toMatchObject({
    queue: "review",
    state: "queued",
  });
});

it("lets another connection claim it right away", async () => {
  const holder = await joinTeam(await createTeam());
  const pair = await holdClaim(holder);
  await giveBack(holder, pair);
  const next = await claimAttempt(await connect(holder), pair.attempt_id);
  expect(next.claim_id).not.toBe(pair.claim_id);
  expect(await giveBack(holder, pair)).toEqual(failure("claim_lost"));
});

it("accepts the last second of a claim and rejects the exact second of its expiry", async () => {
  const holder = await joinTeam(await createTeam());
  const results = await inOneSecond(async () => {
    const [last, expired] = [await holdClaim(holder), await holdClaim(holder)];
    await setClaimExpiry(holder.teamId, last.attempt_id, 1);
    await setClaimExpiry(holder.teamId, expired.attempt_id, 0);
    return [await giveBack(holder, last), await giveBack(holder, expired)];
  });
  expect(results[0]?.ok).toBe(true);
  expect(results[1]).toEqual(failure("claim_lost"));
});

it("rejects other connections and replaced claims without touching the holder", async () => {
  const holder = await joinTeam(await createTeam());
  const stale = await holdClaim(holder);
  await setClaimExpiry(holder.teamId, stale.attempt_id, 0);
  const current = await claimAttempt(holder, stale.attempt_id);
  const row = await readAttempt(holder.teamId, stale.attempt_id);
  expect(await giveBack(holder, stale)).toEqual(failure("claim_lost"));
  expect(await giveBack(await connect(holder), current)).toEqual(failure("claim_lost"));
  expect(await readAttempt(holder.teamId, stale.attempt_id)).toEqual(row);
});

it("replays its result without releasing the claim of the next holder", async () => {
  const holder = await joinTeam(await createTeam());
  const pair = await holdClaim(holder);
  const other = await holdClaim(holder);
  const key = crypto.randomUUID();
  const original = await giveBack(holder, pair, key);
  await claimAttempt(holder, pair.attempt_id);
  const row = await readAttempt(holder.teamId, pair.attempt_id);
  expect(await giveBack(holder, pair, key)).toEqual(original);
  expect(await readAttempt(holder.teamId, pair.attempt_id)).toEqual(row);
  expect(await giveBack(holder, other, key)).toEqual(failure("key_reused"));
  expect((await readAttempt(holder.teamId, other.attempt_id))?.state).toBe("claimed");
});

it("returns one result to two concurrent requests with the same key", async () => {
  const holder = await joinTeam(await createTeam());
  const pair = await holdClaim(holder);
  const key = crypto.randomUUID();
  const [first, second] = await Promise.all([
    giveBack(holder, pair, key),
    giveBack(holder, pair, key),
  ]);
  expect(first.ok).toBe(true);
  expect(second).toEqual(first);
});

it("treats unknown attempts and those of other teams alike", async () => {
  const holder = await joinTeam(await createTeam());
  const stranger = await joinTeam(await createTeam());
  const pair = await holdClaim(holder);
  expect(await giveBack(stranger, pair)).toEqual(failure("not_found"));
  expect(await giveBack(holder, { ...pair, attempt_id: crypto.randomUUID() })).toEqual(
    failure("not_found"),
  );
  expect((await readAttempt(holder.teamId, pair.attempt_id))?.state).toBe("claimed");
});

it.each([
  { name: "member", revoke: removeMember },
  { name: "connection", revoke: revokeConnection },
])("denies a $name removed before or during the request", async ({ revoke }) => {
  const holder = await joinTeam(await createTeam());
  const pair = await holdClaim(holder);
  const during = await giveBack(
    holder,
    pair,
    crypto.randomUUID(),
    beforeWrite(() => revoke(holder)),
  );
  expect(during).toEqual(failure("forbidden"));
  expect(await giveBack(holder, pair)).toEqual(failure("forbidden"));
  expect((await readAttempt(holder.teamId, pair.attempt_id))?.state).toBe("claimed");
});
