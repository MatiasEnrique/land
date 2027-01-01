import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import {
  beforeWrite,
  claimAttempt,
  holdClaim,
  inOneSecond,
  newSha,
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
  setRole,
} from "../../test/team-fixture";
import type { Actor } from "../auth/actor";
import type { ConflictReason } from "../db/schema";
import { claim } from "./claim";
import { conflict } from "./conflict";
import { release } from "./release";
import { failure } from "./result";

const close = (
  actor: Actor,
  pair: Claimed,
  {
    key = crypto.randomUUID(),
    reason = "merge_conflict",
    database = env.DB,
  }: { key?: string; reason?: ConflictReason; database?: D1Database } = {},
) => conflict(database, actor, { idempotency_key: key, ...pair, reason });

it.each(["merge_conflict", "missing_commit", "checks_failed", "changes_requested"] as const)(
  "closes the attempt with the reason %s and without a claim",
  async (reason) => {
    const holder = await joinTeam(await createTeam());
    const { now, queued, result } = await inOneSecond(async (second) => {
      const attemptId = await queueAttempt(holder, { first_queued_at: 1000, queued_at: 2000 });
      const row = await readAttempt(holder.teamId, attemptId);
      const claimed = await claimAttempt(holder, attemptId);
      return { now: second, queued: row, result: await close(holder, claimed, { reason }) };
    });
    const attemptId = queued?.attempt_id ?? "";
    expect(result).toEqual({ ok: true, data: { attempt_id: attemptId, state: "conflict" } });
    expect(await readAttempt(holder.teamId, attemptId)).toEqual({
      ...queued,
      state: "conflict",
      reason,
      ended_at: now,
      execution_id: expect.any(String),
    });
  },
);

it("is final: nobody can claim it and its version is free for a single successor", async () => {
  const holder = await joinTeam(await createTeam());
  const version = { implementation_id: crypto.randomUUID(), source_sha: newSha() };
  const claimed = await holdClaim(holder, version);
  const attemptId = claimed.attempt_id;
  await close(holder, claimed);
  const row = await readAttempt(holder.teamId, attemptId);
  expect(
    await claim(env.DB, holder, { idempotency_key: crypto.randomUUID(), attempt_id: attemptId }),
  ).toEqual(failure("unavailable"));
  expect(await close(holder, claimed)).toEqual(failure("claim_lost"));
  expect(await readAttempt(holder.teamId, attemptId)).toEqual(row);

  const successor = { ...version, attempt_number: 2, retry_of: attemptId };
  await queueAttempt(holder, successor);
  await expect(queueAttempt(holder, { ...successor, source_sha: newSha() })).rejects.toThrow(
    "UNIQUE constraint failed",
  );
});

it("leaves a review to who administers the team. Who no longer does can release it", async () => {
  const holder = await joinAsAdmin(await createTeam());
  const pair = await holdClaim(holder, { queue: "review" });
  const row = await readAttempt(holder.teamId, pair.attempt_id);
  await setRole(holder, "member");
  expect(await close(holder, pair, { reason: "changes_requested" })).toEqual(failure("forbidden"));
  expect(await readAttempt(holder.teamId, pair.attempt_id)).toEqual(row);
  const released = await release(env.DB, holder, { idempotency_key: crypto.randomUUID(), ...pair });
  expect(released.ok).toBe(true);
});

it("accepts the last second of a claim and rejects the exact second of its expiry", async () => {
  const holder = await joinTeam(await createTeam());
  const results = await inOneSecond(async () => {
    const [last, expired] = [await holdClaim(holder), await holdClaim(holder)];
    await setClaimExpiry(holder.teamId, last.attempt_id, 1);
    await setClaimExpiry(holder.teamId, expired.attempt_id, 0);
    return [await close(holder, last), await close(holder, expired)];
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
  expect(await close(holder, stale)).toEqual(failure("claim_lost"));
  expect(await close(await connect(holder), current)).toEqual(failure("claim_lost"));
  expect(await readAttempt(holder.teamId, stale.attempt_id)).toEqual(row);
});

it("replays its result and rejects the key with another reason", async () => {
  const holder = await joinTeam(await createTeam());
  const pair = await holdClaim(holder);
  const key = crypto.randomUUID();
  const original = await close(holder, pair, { key });
  const row = await readAttempt(holder.teamId, pair.attempt_id);
  expect(await close(holder, pair, { key })).toEqual(original);
  expect(await close(holder, pair, { key, reason: "missing_commit" })).toEqual(
    failure("key_reused"),
  );
  expect(await readAttempt(holder.teamId, pair.attempt_id)).toEqual(row);
});

it("returns one result to two concurrent requests with the same key", async () => {
  const holder = await joinTeam(await createTeam());
  const pair = await holdClaim(holder);
  const key = crypto.randomUUID();
  const [first, second] = await Promise.all([
    close(holder, pair, { key }),
    close(holder, pair, { key }),
  ]);
  expect(first.ok).toBe(true);
  expect(second).toEqual(first);
});

it("treats unknown attempts and those of other teams alike", async () => {
  const holder = await joinTeam(await createTeam());
  const stranger = await joinTeam(await createTeam());
  const pair = await holdClaim(holder);
  expect(await close(stranger, pair)).toEqual(failure("not_found"));
  expect(await close(holder, { ...pair, attempt_id: crypto.randomUUID() })).toEqual(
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
  const database = beforeWrite(() => revoke(holder));
  expect(await close(holder, pair, { database })).toEqual(failure("forbidden"));
  expect(await close(holder, pair)).toEqual(failure("forbidden"));
  expect((await readAttempt(holder.teamId, pair.attempt_id))?.state).toBe("claimed");
});
