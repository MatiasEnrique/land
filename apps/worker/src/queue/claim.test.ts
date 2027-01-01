import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import {
  connect,
  createTeam,
  joinAsAdmin,
  joinTeam,
  removeMember,
  revokeConnection,
  setRole,
} from "../../test/team-fixture";
import { beforeWrite, queueAttempt, readAttempt, setClaimExpiry } from "../../test/queue-fixture";
import type { Actor } from "../auth/actor";
import { claim } from "./claim";
import { failure } from "./result";

const reserve = (actor: Actor, attemptId: string, key: string = crypto.randomUUID()) =>
  claim(env.DB, actor, { idempotency_key: key, attempt_id: attemptId });

it("reserves a queued attempt with the policy of the team for five minutes", async () => {
  const integrator = await joinTeam(await createTeam("preserve"));
  const attemptId = await queueAttempt(integrator);
  const before = Date.now();
  const result = await reserve(integrator, attemptId);
  expect(result).toEqual({
    ok: true,
    data: {
      attempt_id: attemptId,
      claim_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      expires_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
      policy: "preserve",
    },
  });
  if (!result.ok) {
    return;
  }
  const duration = (Date.parse(result.data.expires_at) - before) / 1000;
  expect(duration).toBeGreaterThan(298);
  expect(duration).toBeLessThan(302);
});

it("reserves a change in review for an hour, and only for the administration", async () => {
  const author = await joinTeam(await createTeam());
  const reviewer = await joinAsAdmin(author.teamId);
  const attemptId = await queueAttempt(author, { queue: "review" });
  const row = await readAttempt(author.teamId, attemptId);
  expect(await reserve(author, attemptId)).toEqual(failure("forbidden"));
  expect(await readAttempt(author.teamId, attemptId)).toEqual(row);

  const before = Date.now();
  const result = await reserve(reviewer, attemptId);
  const duration = (Date.parse(result.ok ? result.data.expires_at : "") - before) / 1000;
  expect(duration).toBeGreaterThan(3598);
  expect(duration).toBeLessThan(3602);
  expect((await readAttempt(author.teamId, attemptId))?.queue).toBe("review");
  expect(await reserve(await joinAsAdmin(author.teamId), attemptId)).toEqual(
    failure("unavailable"),
  );

  const other = await queueAttempt(author, { queue: "review" });
  const late = await claim(
    beforeWrite(() => setRole(reviewer, "member")),
    reviewer,
    { idempotency_key: crypto.randomUUID(), attempt_id: other },
  );
  expect(late).toEqual(failure("forbidden"));
  expect((await readAttempt(author.teamId, other))?.state).toBe("queued");
});

it("lets only one of two connections win", async () => {
  const first = await joinTeam(await createTeam());
  const second = await connect(first);
  const attemptId = await queueAttempt(first);
  const results = await Promise.all([reserve(first, attemptId), reserve(second, attemptId)]);
  expect(results.filter((result) => result.ok)).toHaveLength(1);
  expect(results).toContainEqual(failure("unavailable"));
});

it("reassigns at the exact second of expiry and replays the first result untouched", async () => {
  const first = await joinTeam(await createTeam());
  const second = await connect(first);
  const attemptId = await queueAttempt(first);
  const key = crypto.randomUUID();
  const original = await reserve(first, attemptId, key);
  await setClaimExpiry(first.teamId, attemptId, 0);
  const reassigned = await reserve(second, attemptId);
  expect(reassigned.ok).toBe(true);
  const row = await readAttempt(first.teamId, attemptId);
  expect(await reserve(first, attemptId, key)).toEqual(original);
  expect(await readAttempt(first.teamId, attemptId)).toEqual(row);
  expect(row?.claimed_by_grant_id).toBe(second.grantId);
});

it("rejects a key used with another attempt", async () => {
  const integrator = await joinTeam(await createTeam());
  const key = crypto.randomUUID();
  await reserve(integrator, await queueAttempt(integrator), key);
  const other = await queueAttempt(integrator);
  expect(await reserve(integrator, other, key)).toEqual(failure("key_reused"));
  expect((await readAttempt(integrator.teamId, other))?.state).toBe("queued");
});

it("reverts the second of two concurrent requests with the same key", async () => {
  const integrator = await joinTeam(await createTeam());
  const attemptId = await queueAttempt(integrator);
  const key = crypto.randomUUID();
  const [first, second] = await Promise.all([
    reserve(integrator, attemptId, key),
    reserve(integrator, attemptId, key),
  ]);
  expect(first.ok).toBe(true);
  expect(second).toEqual(first);
});

it("hides attempts of other teams", async () => {
  const owner = await joinTeam(await createTeam());
  const stranger = await joinTeam(await createTeam());
  const attemptId = await queueAttempt(owner);
  expect(await reserve(stranger, attemptId)).toEqual(failure("not_found"));
  expect((await readAttempt(owner.teamId, attemptId))?.state).toBe("queued");
});

it("denies a removed member, including their previous receipt", async () => {
  const integrator = await joinTeam(await createTeam());
  const attemptId = await queueAttempt(integrator);
  const other = await queueAttempt(integrator);
  const key = crypto.randomUUID();
  await reserve(integrator, attemptId, key);
  await removeMember(integrator);
  expect(await reserve(integrator, attemptId, key)).toEqual(failure("forbidden"));
  expect(await reserve(integrator, other)).toEqual(failure("forbidden"));
  expect((await readAttempt(integrator.teamId, other))?.state).toBe("queued");
});

it.each([
  { name: "member", revoke: removeMember },
  { name: "connection", revoke: revokeConnection },
])("reserves nothing for a $name that loses access before the write", async ({ revoke }) => {
  const integrator = await joinTeam(await createTeam());
  const attemptId = await queueAttempt(integrator);
  const row = await readAttempt(integrator.teamId, attemptId);
  const late = await claim(
    beforeWrite(() => revoke(integrator)),
    integrator,
    { idempotency_key: crypto.randomUUID(), attempt_id: attemptId },
  );
  expect(late).toEqual(failure("forbidden"));
  expect(await readAttempt(integrator.teamId, attemptId)).toEqual(row);
});
