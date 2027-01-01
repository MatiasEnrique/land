import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import {
  beforeWrite,
  claimAttempt,
  holdClaim,
  inOneSecond,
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
  setRole,
} from "../../test/team-fixture";
import type { Actor } from "../auth/actor";
import { MERGE_CLAIM_SECONDS, REVIEW_CLAIM_SECONDS } from "./claim-conditions";
import { renew } from "./renew";
import { failure } from "./result";

const extend = (
  actor: Actor,
  pair: Claimed,
  key: string = crypto.randomUUID(),
  database = env.DB,
) => renew(database, actor, { idempotency_key: key, ...pair });

it.each([
  ["merge", MERGE_CLAIM_SECONDS],
  ["review", REVIEW_CLAIM_SECONDS],
] as const)(
  "extends a claim to %s from now and keeps its ID and policy",
  async (queue, seconds) => {
    const holder = await joinAsAdmin(await createTeam("squash"));
    const pair = await holdClaim(holder, { queue });
    await env.DB.prepare("update organization set policy = 'preserve' where id = ?")
      .bind(holder.teamId)
      .run();
    const { now, result } = await inOneSecond(async (second) => {
      await setClaimExpiry(holder.teamId, pair.attempt_id, 20);
      return { now: second, result: await extend(holder, pair) };
    });
    const expiresAt = now + seconds;
    expect(result).toEqual({
      ok: true,
      data: {
        ...pair,
        expires_at: new Date(expiresAt * 1000).toISOString().replace(".000Z", "Z"),
        policy: "squash",
      },
    });
    expect((await readAttempt(holder.teamId, pair.attempt_id))?.expires_at).toBe(expiresAt);
  },
);

it("denies a review to someone who no longer administers the team", async () => {
  const holder = await joinAsAdmin(await createTeam());
  const [review, merge] = [await holdClaim(holder, { queue: "review" }), await holdClaim(holder)];
  const row = await readAttempt(holder.teamId, review.attempt_id);
  await setRole(holder, "member");
  expect(await extend(holder, review)).toEqual(failure("forbidden"));
  expect(await readAttempt(holder.teamId, review.attempt_id)).toEqual(row);
  expect((await extend(holder, merge)).ok).toBe(true);
});

it("accepts the last second of a claim and rejects the exact second of its expiry", async () => {
  const holder = await joinTeam(await createTeam());
  const results = await inOneSecond(async () => {
    const [last, expired] = [await holdClaim(holder), await holdClaim(holder)];
    await setClaimExpiry(holder.teamId, last.attempt_id, 1);
    await setClaimExpiry(holder.teamId, expired.attempt_id, 0);
    return [await extend(holder, last), await extend(holder, expired)];
  });
  expect(results[0]?.ok).toBe(true);
  expect(results[1]).toEqual(failure("claim_lost"));
});

it("rejects other connections, even of the same user, and unknown claims", async () => {
  const holder = await joinTeam(await createTeam());
  const pair = await holdClaim(holder);
  const row = await readAttempt(holder.teamId, pair.attempt_id);
  expect(await extend(await connect(holder), pair)).toEqual(failure("claim_lost"));
  expect(await extend(await joinTeam(holder.teamId), pair)).toEqual(failure("claim_lost"));
  expect(await extend(holder, { ...pair, claim_id: crypto.randomUUID() })).toEqual(
    failure("claim_lost"),
  );
  expect(await readAttempt(holder.teamId, pair.attempt_id)).toEqual(row);
});

it("rejects a stale request after the same connection claimed again", async () => {
  const holder = await joinTeam(await createTeam());
  const stale = await holdClaim(holder);
  await setClaimExpiry(holder.teamId, stale.attempt_id, 0);
  const current = await claimAttempt(holder, stale.attempt_id);
  const row = await readAttempt(holder.teamId, stale.attempt_id);
  expect(current.claim_id).not.toBe(stale.claim_id);
  expect(await extend(holder, stale)).toEqual(failure("claim_lost"));
  expect(await readAttempt(holder.teamId, stale.attempt_id)).toEqual(row);
});

it("replays the first result after the claim expired and was reassigned", async () => {
  const holder = await joinTeam(await createTeam());
  const next = await connect(holder);
  const pair = await holdClaim(holder);
  const key = crypto.randomUUID();
  const original = await extend(holder, pair, key);
  expect(original.ok).toBe(true);
  await setClaimExpiry(holder.teamId, pair.attempt_id, 0);
  await claimAttempt(next, pair.attempt_id);
  const row = await readAttempt(holder.teamId, pair.attempt_id);
  expect(await extend(holder, pair, key)).toEqual(original);
  expect(await readAttempt(holder.teamId, pair.attempt_id)).toEqual(row);
  expect(row?.claimed_by_grant_id).toBe(next.grantId);
});

it("rejects a key used with another claim", async () => {
  const holder = await joinTeam(await createTeam());
  const [first, second] = [await holdClaim(holder), await holdClaim(holder)];
  const key = crypto.randomUUID();
  await extend(holder, first, key);
  const row = await readAttempt(holder.teamId, second.attempt_id);
  expect(await extend(holder, second, key)).toEqual(failure("key_reused"));
  expect(await readAttempt(holder.teamId, second.attempt_id)).toEqual(row);
});

it("reverts a request when the same key was recorded after it read the receipt", async () => {
  const holder = await joinTeam(await createTeam());
  const pair = await holdClaim(holder);
  const key = crypto.randomUUID();
  let winner: unknown;
  let row: unknown;
  const late = await extend(
    holder,
    pair,
    key,
    beforeWrite(async () => {
      winner = await extend(holder, pair, key);
      row = await readAttempt(holder.teamId, pair.attempt_id);
    }),
  );
  expect(late).toEqual(winner);
  expect(await readAttempt(holder.teamId, pair.attempt_id)).toEqual(row);
});

it("treats unknown attempts and those of other teams alike", async () => {
  const holder = await joinTeam(await createTeam());
  const stranger = await joinTeam(await createTeam());
  const pair = await holdClaim(holder);
  const row = await readAttempt(holder.teamId, pair.attempt_id);
  expect(await extend(stranger, pair)).toEqual(failure("not_found"));
  expect(await extend(holder, { ...pair, attempt_id: crypto.randomUUID() })).toEqual(
    failure("not_found"),
  );
  expect(await readAttempt(holder.teamId, pair.attempt_id)).toEqual(row);
});

it.each([
  { name: "member", revoke: removeMember },
  { name: "connection", revoke: revokeConnection },
])("denies a $name removed before or during the request", async ({ revoke }) => {
  const holder = await joinTeam(await createTeam());
  const pair = await holdClaim(holder);
  const key = crypto.randomUUID();
  await extend(holder, pair, key);
  const row = await readAttempt(holder.teamId, pair.attempt_id);
  const during = await extend(
    holder,
    pair,
    crypto.randomUUID(),
    beforeWrite(() => revoke(holder)),
  );
  expect(during).toEqual(failure("forbidden"));
  expect(await extend(holder, pair, key)).toEqual(failure("forbidden"));
  expect(await readAttempt(holder.teamId, pair.attempt_id)).toEqual(row);
});
