import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import {
  connect,
  createTeam,
  joinTeam,
  removeMember,
  revokeConnection,
} from "../../test/team-fixture";
import {
  beforeWrite,
  claimAttempts,
  publishAttempts,
  queueAttempt,
  readAttempt,
  readReceipts,
  setClaimExpiry,
} from "../../test/queue-fixture";
import type { Actor } from "../auth/actor";
import { cancel } from "./cancel";
import { claim } from "./claim";
import { failure } from "./result";

const withdraw = (
  actor: Actor,
  attemptId: string,
  key: string = crypto.randomUUID(),
  database = env.DB,
) => cancel(database, actor, { idempotency_key: key, attempt_id: attemptId });

const cancelled = (attemptId: string) => ({
  ok: true,
  data: { attempt_id: attemptId, state: "cancelled" },
});

it("cancels a queued attempt from any connection of its author", async () => {
  const author = await joinTeam(await createTeam());
  const attemptId = await queueAttempt(author);
  expect(await withdraw(await connect(author), attemptId)).toEqual(cancelled(attemptId));
  const row = await readAttempt(author.teamId, attemptId);
  expect(row?.state).toBe("cancelled");
  expect(row?.ended_at).not.toBeNull();
});

it.each([300, 0])("cancels a claim that lasts %d seconds and removes it", async (seconds) => {
  const author = await joinTeam(await createTeam());
  const integrator = await joinTeam(author.teamId);
  const attemptId = await queueAttempt(author);
  await claimAttempts(integrator, [attemptId]);
  await setClaimExpiry(author.teamId, attemptId, seconds);
  expect(await withdraw(author, attemptId)).toEqual(cancelled(attemptId));
  expect(await readAttempt(author.teamId, attemptId)).toMatchObject({
    state: "cancelled",
    claim_id: null,
    claimed_by_grant_id: null,
    expires_at: null,
    policy: null,
  });
});

it("rejects an unknown attempt and hides those of other teams", async () => {
  const author = await joinTeam(await createTeam());
  const stranger = await joinTeam(await createTeam());
  const attemptId = await queueAttempt(author);
  expect(await withdraw(author, crypto.randomUUID())).toEqual(failure("not_found"));
  expect(await withdraw(stranger, attemptId)).toEqual(failure("not_found"));
  expect((await readAttempt(author.teamId, attemptId))?.state).toBe("queued");
});

it("lets only the author cancel, not the integrator that holds the claim", async () => {
  const author = await joinTeam(await createTeam());
  const integrator = await joinTeam(author.teamId);
  const attemptId = await queueAttempt(author);
  await claimAttempts(integrator, [attemptId]);
  expect(await withdraw(integrator, attemptId)).toEqual(failure("forbidden"));
  expect((await readAttempt(author.teamId, attemptId))?.state).toBe("claimed");
});

it("rejects an attempt that is publishing or closed", async () => {
  const author = await joinTeam(await createTeam());
  const publishing = await queueAttempt(author);
  const integrated = await queueAttempt(author);
  await publishAttempts(author, [publishing], false);
  await publishAttempts(author, [integrated], true);
  const attemptIds = [
    publishing,
    integrated,
    await queueAttempt(author, { state: "cancelled", ended_at: 1 }),
    await queueAttempt(author, { state: "conflict", reason: "missing_commit", ended_at: 1 }),
  ];
  for (const attemptId of attemptIds) {
    const row = await readAttempt(author.teamId, attemptId);
    expect(await withdraw(author, attemptId)).toEqual(failure("invalid_state"));
    expect(await readAttempt(author.teamId, attemptId)).toEqual(row);
  }
});

it("replays the first result and rejects the key with another attempt", async () => {
  const author = await joinTeam(await createTeam());
  const attemptId = await queueAttempt(author);
  const other = await queueAttempt(author);
  const key = crypto.randomUUID();
  await withdraw(author, attemptId, key);
  const row = await readAttempt(author.teamId, attemptId);
  expect(await withdraw(author, attemptId, key)).toEqual(cancelled(attemptId));
  expect(await readAttempt(author.teamId, attemptId)).toEqual(row);
  expect(await withdraw(author, other, key)).toEqual(failure("key_reused"));
  expect((await readAttempt(author.teamId, other))?.state).toBe("queued");
});

it("does not cancel if a publication wins after the first read", async () => {
  const author = await joinTeam(await createTeam());
  const attemptId = await queueAttempt(author);
  const database = beforeWrite(() => publishAttempts(author, [attemptId], false));
  expect(await withdraw(author, attemptId, crypto.randomUUID(), database)).toEqual(
    failure("invalid_state"),
  );
  expect((await readAttempt(author.teamId, attemptId))?.state).toBe("publishing");
});

it("cannot be claimed after it was cancelled", async () => {
  const author = await joinTeam(await createTeam());
  const attemptId = await queueAttempt(author);
  const database = beforeWrite(() => withdraw(author, attemptId));
  const input = { idempotency_key: crypto.randomUUID(), attempt_id: attemptId };
  expect(await claim(database, author, input)).toEqual(failure("unavailable"));
});

it("denies a revoked connection, including its previous receipt", async () => {
  const author = await joinTeam(await createTeam());
  const attemptId = await queueAttempt(author);
  const other = await queueAttempt(author);
  const key = crypto.randomUUID();
  await withdraw(author, attemptId, key);
  await revokeConnection(author);
  expect(await withdraw(author, attemptId, key)).toEqual(failure("forbidden"));
  expect(await withdraw(author, other)).toEqual(failure("forbidden"));
  expect((await readAttempt(author.teamId, other))?.state).toBe("queued");
});

it("changes nothing if the member is removed after the first read", async () => {
  const author = await joinTeam(await createTeam());
  const attemptId = await queueAttempt(author);
  const database = beforeWrite(() => removeMember(author));
  expect(await withdraw(author, attemptId, crypto.randomUUID(), database)).toEqual(
    failure("forbidden"),
  );
  expect((await readAttempt(author.teamId, attemptId))?.state).toBe("queued");
  expect(await readReceipts(author.teamId, "cancel")).toEqual([]);
});
