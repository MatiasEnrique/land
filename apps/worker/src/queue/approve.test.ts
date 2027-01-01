import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import {
  beforeWrite,
  claimAttempt,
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
  setRole,
} from "../../test/team-fixture";
import type { Actor } from "../auth/actor";
import type { AttemptTable } from "../db/schema";
import { approve } from "./approve";
import { cancel } from "./cancel";
import { failure } from "./result";

const accept = (
  actor: Actor,
  pair: Claimed,
  key: string = crypto.randomUUID(),
  database = env.DB,
) => approve(database, actor, { idempotency_key: key, ...pair });

/** A change of a member that waits in review, already claimed by a reviewer. */
async function startReview(values: Partial<AttemptTable> = {}) {
  const author = await joinTeam(await createTeam());
  const reviewer = await joinAsAdmin(author.teamId);
  const attemptId = await queueAttempt(author, { queue: "review", ...values });
  const queued = await readAttempt(author.teamId, attemptId);
  return { author, reviewer, queued, pair: await claimAttempt(reviewer, attemptId) };
}

it.each(["owner", "admin"])("lets the %s move a change to the merge queue", async (role) => {
  const { reviewer, queued, pair } = await startReview({ first_queued_at: 1000, queued_at: 2000 });
  await setRole(reviewer, role);
  expect(await accept(reviewer, pair)).toEqual({
    ok: true,
    data: {
      attempt_id: pair.attempt_id,
      queue: "merge",
      state: "queued",
      repo: "github.com/equipo/proyecto",
      target_ref: "refs/heads/main",
    },
  });
  // It keeps its dates, so it keeps its place.
  expect(await readAttempt(reviewer.teamId, pair.attempt_id)).toEqual({
    ...queued,
    queue: "merge",
    execution_id: expect.any(String),
  });
});

it("denies a member, also with a claim from when they administered the team", async () => {
  const { author, reviewer, pair } = await startReview();
  const claimed = await readAttempt(reviewer.teamId, pair.attempt_id);
  await setRole(reviewer, "member");
  expect(await accept(reviewer, pair)).toEqual(failure("forbidden"));
  expect(await accept(author, pair)).toEqual(failure("forbidden"));
  expect(await readAttempt(reviewer.teamId, pair.attempt_id)).toEqual(claimed);
});

it("denies someone who stops administering the team during the request", async () => {
  const { reviewer, pair } = await startReview();
  const database = beforeWrite(() => setRole(reviewer, "member"));
  expect(await accept(reviewer, pair, crypto.randomUUID(), database)).toEqual(failure("forbidden"));
  expect(await readAttempt(reviewer.teamId, pair.attempt_id)).toMatchObject({
    queue: "review",
    state: "claimed",
  });
});

it("rejects what is already in the merge queue", async () => {
  const reviewer = await joinAsAdmin(await createTeam());
  const pair = await claimAttempt(reviewer, await queueAttempt(reviewer));
  const claimed = await readAttempt(reviewer.teamId, pair.attempt_id);
  expect(await accept(reviewer, pair)).toEqual(failure("invalid_state"));
  expect(await readAttempt(reviewer.teamId, pair.attempt_id)).toEqual(claimed);

  const review = await startReview();
  await accept(review.reviewer, review.pair);
  expect(await accept(review.reviewer, review.pair)).toEqual(failure("invalid_state"));
});

it("accepts the last second of a claim and rejects the exact second of its expiry", async () => {
  const results = await inOneSecond(async () => {
    const [last, expired] = [await startReview(), await startReview()];
    await setClaimExpiry(last.reviewer.teamId, last.pair.attempt_id, 1);
    await setClaimExpiry(expired.reviewer.teamId, expired.pair.attempt_id, 0);
    return [await accept(last.reviewer, last.pair), await accept(expired.reviewer, expired.pair)];
  });
  expect(results[0]?.ok).toBe(true);
  expect(results[1]).toEqual(failure("claim_lost"));
});

it("rejects other connections, replaced claims and withdrawn changes", async () => {
  const { author, reviewer, pair } = await startReview();
  await setClaimExpiry(reviewer.teamId, pair.attempt_id, 0);
  const current = await claimAttempt(reviewer, pair.attempt_id);
  const row = await readAttempt(reviewer.teamId, pair.attempt_id);
  expect(await accept(reviewer, pair)).toEqual(failure("claim_lost"));
  expect(await accept(await connect(reviewer), current)).toEqual(failure("claim_lost"));
  expect(await readAttempt(reviewer.teamId, pair.attempt_id)).toEqual(row);

  await cancel(env.DB, author, {
    idempotency_key: crypto.randomUUID(),
    attempt_id: pair.attempt_id,
  });
  expect(await accept(reviewer, current)).toEqual(failure("claim_lost"));
  expect(await readAttempt(reviewer.teamId, pair.attempt_id)).toMatchObject({
    queue: "review",
    state: "cancelled",
  });
});

it("replays its result and rejects the key for another attempt", async () => {
  const { author, reviewer, pair } = await startReview();
  const key = crypto.randomUUID();
  const [first, second] = await Promise.all([
    accept(reviewer, pair, key),
    accept(reviewer, pair, key),
  ]);
  expect(first.ok).toBe(true);
  expect(second).toEqual(first);
  const other = await claimAttempt(reviewer, await queueAttempt(author, { queue: "review" }));
  expect(await accept(reviewer, other, key)).toEqual(failure("key_reused"));
  expect((await readAttempt(reviewer.teamId, other.attempt_id))?.queue).toBe("review");
});

it("treats unknown attempts and those of other teams alike", async () => {
  const { reviewer, pair } = await startReview();
  const stranger = await joinAsAdmin(await createTeam());
  expect(await accept(stranger, pair)).toEqual(failure("not_found"));
  expect(await accept(reviewer, { ...pair, attempt_id: crypto.randomUUID() })).toEqual(
    failure("not_found"),
  );
  expect((await readAttempt(reviewer.teamId, pair.attempt_id))?.queue).toBe("review");
});

it.each([
  { name: "member", revoke: removeMember },
  { name: "connection", revoke: revokeConnection },
])("denies a $name removed before or during the request", async ({ revoke }) => {
  const { reviewer, pair } = await startReview();
  const database = beforeWrite(() => revoke(reviewer));
  expect(await accept(reviewer, pair, crypto.randomUUID(), database)).toEqual(failure("forbidden"));
  expect(await accept(reviewer, pair)).toEqual(failure("forbidden"));
  expect((await readAttempt(reviewer.teamId, pair.attempt_id))?.queue).toBe("review");
});
