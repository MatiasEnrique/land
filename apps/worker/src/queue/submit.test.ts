import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import {
  connect,
  createTeam,
  joinTeam,
  removeMember,
  reviewChangesOf,
} from "../../test/team-fixture";
import {
  beforeWrite,
  newSha,
  publishAttempts,
  queueAttempt,
  readAttempt,
  readReceipts,
  setClaimExpiry,
} from "../../test/queue-fixture";
import type { Actor } from "../auth/actor";
import type { AttemptTable } from "../db/schema";
import { cancel } from "./cancel";
import { claim } from "./claim";
import { list } from "./list";
import { failure } from "./result";
import { submit } from "./submit";
import type { SubmitInput } from "./submit";

const version = {
  repo: "github.com/equipo/proyecto",
  source_ref: "refs/heads/stock",
  target_ref: "refs/heads/main",
};

const send = (actor: Actor, values: Partial<SubmitInput> = {}, database = env.DB) =>
  submit(database, actor, {
    idempotency_key: crypto.randomUUID(),
    ...version,
    source_sha: newSha(),
    ...values,
  });

async function sent(actor: Actor, values: Partial<SubmitInput> = {}) {
  const result = await send(actor, values);
  if (!result.ok) {
    throw new Error(result.error.code);
  }
  return result.data;
}

/** An attempt returned to its author an hour after it entered the queue. */
const conflicted = (author: Actor, values: Partial<AttemptTable> = {}) =>
  queueAttempt(author, {
    first_queued_at: 1_790_000_000,
    queued_at: 1_790_000_000,
    state: "conflict",
    reason: "merge_conflict",
    ended_at: 1_790_003_600,
    ...values,
  });

async function readTeam(teamId: string) {
  const { results } = await env.DB.prepare(
    "select * from attempt where team_id = ? order by attempt_number, queued_at",
  )
    .bind(teamId)
    .all<AttemptTable>();
  return results;
}

it("queues an exact version", async () => {
  const author = await joinTeam(await createTeam());
  const sha = newSha();
  const data = await sent(author, { source_sha: sha });
  expect(data).toEqual({
    implementation_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    attempt_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    queue: "merge",
    state: "queued",
    created: true,
  });
  const row = await readAttempt(author.teamId, data.attempt_id);
  expect(row).toMatchObject({
    ...version,
    implementation_id: data.implementation_id,
    attempt_number: 1,
    author_id: author.userId,
    source_sha: sha,
    retry_of: null,
    state: "queued",
  });
  expect(row?.first_queued_at).toBe(row?.queued_at);
});

it.each([
  { repo: "github.com/Equipo/Proyecto" },
  { repo: "https://usuario:clave@github.com/equipo/proyecto" },
  { source_ref: "stock" },
  { target_ref: "refs/heads/../main" },
])("rejects identifiers outside their normal form: %j", async (values) => {
  const author = await joinTeam(await createTeam());
  expect(await send(author, values)).toEqual(failure("invalid_input"));
  expect(await readTeam(author.teamId)).toEqual([]);
  expect(await readReceipts(author.teamId, "submit")).toEqual([]);
});

it("sends the changes of a reviewed member to the review queue, in their team only", async () => {
  const author = await joinTeam(await createTeam());
  const teammate = await joinTeam(author.teamId);
  const before = await sent(author);
  await reviewChangesOf(author);
  // Another team reviews the changes of this teammate.
  await reviewChangesOf({ ...teammate, teamId: await createTeam() });
  const sha = newSha();
  const data = await sent(author, { source_sha: sha });
  expect(data).toMatchObject({ queue: "review", state: "queued", created: true });
  expect((await readAttempt(author.teamId, data.attempt_id))?.queue).toBe("review");
  expect(await sent(teammate)).toMatchObject({ queue: "merge" });

  // What was already in a queue stays there, and nobody moves it by sending it again.
  expect((await readAttempt(author.teamId, before.attempt_id))?.queue).toBe("merge");
  expect(await sent(teammate, { source_sha: sha })).toEqual({ ...data, created: false });
  expect((await readAttempt(author.teamId, data.attempt_id))?.queue).toBe("review");
});

it("reviews a correction again, even if the previous commit was approved", async () => {
  const author = await joinTeam(await createTeam());
  await reviewChangesOf(author);
  for (const queue of ["review", "merge"] as const) {
    const previous = await conflicted(author, { queue });
    const data = await sent(author, { retry_of: previous });
    expect(data).toMatchObject({ queue: "review", created: true });
    expect(await readAttempt(author.teamId, data.attempt_id)).toMatchObject({
      queue: "review",
      first_queued_at: 1_790_000_000,
    });
  }
  await env.DB.prepare("delete from reviewed_member where user_id = ?").bind(author.userId).run();
  const previous = await conflicted(author, { queue: "review" });
  expect(await sent(author, { retry_of: previous })).toMatchObject({ queue: "merge" });
});

// The cases of specs/Submission.tla: two authors, two keys and one SHA.
it("shares a queued version and keeps its author, branch and date", async () => {
  const first = await joinTeam(await createTeam());
  const second = await joinTeam(first.teamId);
  const sha = newSha();
  const original = await sent(first, { source_sha: sha });
  const row = await readAttempt(first.teamId, original.attempt_id);
  expect(await sent(second, { source_sha: sha, source_ref: "refs/heads/otra" })).toEqual({
    ...original,
    created: false,
  });
  expect(await readTeam(first.teamId)).toEqual([row]);
  expect(row?.author_id).toBe(first.userId);
  expect(
    await cancel(env.DB, second, {
      idempotency_key: crypto.randomUUID(),
      attempt_id: original.attempt_id,
    }),
  ).toEqual(failure("forbidden"));
});

it.each(["publishing", "integrated"] as const)("shares a version in %s", async (state) => {
  const first = await joinTeam(await createTeam());
  const second = await joinTeam(first.teamId);
  const sha = newSha();
  const original = await sent(first, { source_sha: sha });
  await publishAttempts(first, [original.attempt_id], state === "integrated");
  const rows = await readTeam(first.teamId);
  expect(await sent(second, { source_sha: sha })).toEqual({ ...original, state, created: false });
  expect(await readTeam(first.teamId)).toEqual(rows);
});

it("shares a claimed version with the state clients see", async () => {
  const author = await joinTeam(await createTeam());
  const sha = newSha();
  const { attempt_id: attemptId } = await sent(author, { source_sha: sha });
  await claim(env.DB, author, { idempotency_key: crypto.randomUUID(), attempt_id: attemptId });
  expect((await sent(author, { source_sha: sha })).state).toBe("claimed");
  await setClaimExpiry(author.teamId, attemptId, 0);
  expect((await sent(author, { source_sha: sha })).state).toBe("queued");
});

it("decides at write time when another author takes the version after the first read", async () => {
  const first = await joinTeam(await createTeam());
  const second = await joinTeam(first.teamId);
  const sha = newSha();
  const database = beforeWrite(() => sent(first, { source_sha: sha }));
  const result = await send(second, { source_sha: sha }, database);
  const rows = await readTeam(first.teamId);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.author_id).toBe(first.userId);
  expect(result).toMatchObject({
    ok: true,
    data: { attempt_id: rows[0]?.attempt_id, created: false },
  });
});

it("creates one implementation for simultaneous submissions", async () => {
  const first = await joinTeam(await createTeam());
  const authors = [first, await joinTeam(first.teamId), await joinTeam(first.teamId)];
  const sha = newSha();
  const results = await Promise.all(authors.map((author) => sent(author, { source_sha: sha })));
  expect(results.filter((data) => data.created)).toHaveLength(1);
  expect(new Set(results.map((data) => data.attempt_id)).size).toBe(1);
  expect(await readTeam(first.teamId)).toHaveLength(1);
});

it("accepts the same SHA in another target, repository or team", async () => {
  const author = await joinTeam(await createTeam());
  const stranger = await joinTeam(await createTeam());
  const sha = newSha();
  const results = [
    await sent(author, { source_sha: sha }),
    await sent(author, { source_sha: sha, target_ref: "refs/heads/estable" }),
    await sent(author, { source_sha: sha, repo: "github.com/equipo/otro" }),
    await sent(stranger, { source_sha: sha }),
  ];
  expect(results.map((data) => data.created)).toEqual([true, true, true, true]);
  expect(new Set(results.map((data) => data.implementation_id)).size).toBe(4);
});

it("frees the version of a cancelled attempt", async () => {
  const author = await joinTeam(await createTeam());
  const sha = newSha();
  const first = await sent(author, { source_sha: sha });
  await cancel(env.DB, author, {
    idempotency_key: crypto.randomUUID(),
    attempt_id: first.attempt_id,
  });
  const second = await sent(author, { source_sha: sha });
  expect(second.created).toBe(true);
  expect(second.implementation_id).not.toBe(first.implementation_id);
});

it("replays the first result after the attempt changed", async () => {
  const author = await joinTeam(await createTeam());
  const values = { idempotency_key: crypto.randomUUID(), source_sha: newSha() };
  const original = await sent(author, values);
  await publishAttempts(author, [original.attempt_id], true);
  expect(await sent(author, values)).toEqual(original);
  expect(await readTeam(author.teamId)).toHaveLength(1);
});

it("rejects a key used with another version", async () => {
  const author = await joinTeam(await createTeam());
  const key = crypto.randomUUID();
  await sent(author, { idempotency_key: key });
  expect(await send(author, { idempotency_key: key })).toEqual(failure("key_reused"));
  expect(await readTeam(author.teamId)).toHaveLength(1);
});

it("reverts the second of two concurrent requests with the same key", async () => {
  const author = await joinTeam(await createTeam());
  const values = { idempotency_key: crypto.randomUUID(), source_sha: newSha() };
  let winner;
  const database = beforeWrite(async () => {
    winner = await send(author, values);
  });
  expect(await send(author, values, database)).toEqual(winner);
  expect(await readTeam(author.teamId)).toHaveLength(1);

  const key = crypto.randomUUID();
  const other = beforeWrite(() => send(author, { idempotency_key: key }));
  expect(await send(author, { idempotency_key: key }, other)).toEqual(failure("key_reused"));
  expect(await readTeam(author.teamId)).toHaveLength(2);
});

it("says merge when it replays a receipt from before the review queue", async () => {
  const author = await joinTeam(await createTeam());
  const key = { idempotency_key: crypto.randomUUID(), source_sha: newSha() };
  const original = await sent(author, key);
  await env.DB.prepare(
    "update receipt set result_json = json_remove(result_json, '$.data.queue') where team_id = ?",
  )
    .bind(author.teamId)
    .run();
  expect(await sent(author, key)).toEqual({ ...original, queue: "merge" });
});

it("denies a removed member, including their previous receipt", async () => {
  const author = await joinTeam(await createTeam());
  const values = { idempotency_key: crypto.randomUUID(), source_sha: newSha() };
  await sent(author, values);
  await removeMember(author);
  expect(await send(author, values)).toEqual(failure("forbidden"));
  expect(await send(author)).toEqual(failure("forbidden"));
  expect(await readTeam(author.teamId)).toHaveLength(1);
});

it.each(["first attempt", "correction"])(
  "writes no %s if the member is removed after the first read",
  async (kind) => {
    const author = await joinTeam(await createTeam());
    const attemptId = await conflicted(author);
    const values = kind === "correction" ? { retry_of: attemptId } : {};
    const database = beforeWrite(() => removeMember(author));
    expect(await send(author, values, database)).toEqual(failure("forbidden"));
    expect(await readTeam(author.teamId)).toHaveLength(1);
    expect(await readReceipts(author.teamId, "submit")).toEqual([]);
  },
);

it("gives a correction the implementation and the date of the first submission", async () => {
  const author = await joinTeam(await createTeam());
  const attemptId = await conflicted(author);
  const previous = await readAttempt(author.teamId, attemptId);
  const data = await sent(author, { retry_of: attemptId, source_ref: "refs/heads/stock-2" });
  expect(data).toMatchObject({
    implementation_id: previous?.implementation_id,
    state: "queued",
    created: true,
  });
  const successor = await readAttempt(author.teamId, data.attempt_id);
  expect(successor).toMatchObject({
    author_id: author.userId,
    attempt_number: 2,
    retry_of: attemptId,
    source_ref: "refs/heads/stock-2",
    first_queued_at: previous?.first_queued_at,
  });
  expect(successor?.queued_at).not.toBe(previous?.queued_at);
  expect(await readAttempt(author.teamId, attemptId)).toEqual(previous);
});

it("accepts the SHA of the conflict again and numbers a third attempt", async () => {
  const author = await joinTeam(await createTeam());
  const sha = newSha();
  const first = await conflicted(author, { source_sha: sha });
  const second = await sent(author, { retry_of: first, source_sha: sha });
  await env.DB.prepare(
    "update attempt set state = 'conflict', reason = 'missing_commit', ended_at = 1 where attempt_id = ?",
  )
    .bind(second.attempt_id)
    .run();
  const third = await sent(author, { retry_of: second.attempt_id, source_sha: sha });
  expect(third.implementation_id).toBe(second.implementation_id);
  expect((await readAttempt(author.teamId, third.attempt_id))?.attempt_number).toBe(3);
});

it("rejects an unknown attempt and hides those of other teams", async () => {
  const author = await joinTeam(await createTeam());
  const foreign = await conflicted(await joinTeam(await createTeam()));
  expect(await send(author, { retry_of: crypto.randomUUID() })).toEqual(failure("not_found"));
  expect(await send(author, { retry_of: foreign })).toEqual(failure("not_found"));
  expect(await readTeam(author.teamId)).toEqual([]);
});

it("lets only the author correct an attempt", async () => {
  const author = await joinTeam(await createTeam());
  const other = await joinTeam(author.teamId);
  const attemptId = await conflicted(author);
  expect(await send(other, { retry_of: attemptId })).toEqual(failure("forbidden"));
  expect((await send(await connect(author), { retry_of: attemptId })).ok).toBe(true);
});

it.each([{ target_ref: "refs/heads/estable" }, { repo: "github.com/equipo/otro" }])(
  "rejects a correction for another destination: %j",
  async (values) => {
    const author = await joinTeam(await createTeam());
    const attemptId = await conflicted(author);
    expect(await send(author, { retry_of: attemptId, ...values })).toEqual(
      failure("invalid_retry"),
    );
    expect(await readTeam(author.teamId)).toHaveLength(1);
  },
);

it("corrects only a conflict", async () => {
  const author = await joinTeam(await createTeam());
  const queued = await queueAttempt(author);
  const cancelled = await queueAttempt(author, { state: "cancelled", ended_at: 1 });
  const publishing = await queueAttempt(author);
  const integrated = await queueAttempt(author);
  await publishAttempts(author, [publishing], false);
  await publishAttempts(author, [integrated], true);
  for (const attemptId of [queued, cancelled, publishing, integrated]) {
    expect(await send(author, { retry_of: attemptId })).toEqual(failure("invalid_retry"));
  }
  expect(await readTeam(author.teamId)).toHaveLength(4);
});

it("does not give a correction the version of another implementation", async () => {
  const author = await joinTeam(await createTeam());
  const attemptId = await conflicted(author);
  const sha = newSha();
  const holder = await sent(author, { source_sha: sha });
  expect(await send(author, { retry_of: attemptId, source_sha: sha })).toEqual(
    failure("invalid_retry"),
  );
  await publishAttempts(author, [holder.attempt_id], true);
  expect(await send(author, { retry_of: attemptId, source_sha: sha })).toEqual(
    failure("invalid_retry"),
  );
  expect(await readTeam(author.teamId)).toHaveLength(2);
});

it("returns the existing successor only for its same version", async () => {
  const author = await joinTeam(await createTeam());
  const attemptId = await conflicted(author);
  const sha = newSha();
  const successor = await sent(author, { retry_of: attemptId, source_sha: sha });
  expect(await sent(author, { retry_of: attemptId, source_sha: sha })).toEqual({
    ...successor,
    created: false,
  });
  expect(await send(author, { retry_of: attemptId })).toEqual(failure("invalid_retry"));

  await cancel(env.DB, author, {
    idempotency_key: crypto.randomUUID(),
    attempt_id: successor.attempt_id,
  });
  expect(await sent(author, { retry_of: attemptId, source_sha: sha })).toEqual({
    ...successor,
    state: "cancelled",
    created: false,
  });
  expect(await readTeam(author.teamId)).toHaveLength(2);
});

it("creates one successor for two simultaneous corrections", async () => {
  const author = await joinTeam(await createTeam());
  const attemptId = await conflicted(author);
  const results = await Promise.all([
    send(author, { retry_of: attemptId }),
    send(await connect(author), { retry_of: attemptId }),
  ]);
  expect(results.filter((result) => result.ok)).toHaveLength(1);
  expect(results).toContainEqual(failure("invalid_retry"));
  expect(await readTeam(author.teamId)).toHaveLength(2);
});

it("decides at write time when another connection corrects after the first read", async () => {
  const author = await joinTeam(await createTeam());
  const attemptId = await conflicted(author);
  const sha = newSha();
  const correct = () => sent(author, { retry_of: attemptId, source_sha: sha });
  const same = await send(author, { retry_of: attemptId, source_sha: sha }, beforeWrite(correct));
  expect(same).toMatchObject({ ok: true, data: { created: false } });
  expect(await readTeam(author.teamId)).toHaveLength(2);
});

it("lists a correction first and a voluntary submission last", async () => {
  const author = await joinTeam(await createTeam());
  const waiting = await queueAttempt(author, { first_queued_at: 1_700_000_000 });
  const sha = newSha();
  const withdrawn = await queueAttempt(author, {
    source_sha: sha,
    first_queued_at: 1_600_000_000,
  });
  const correction = await sent(author, { retry_of: await conflicted(author) });
  await cancel(env.DB, author, { idempotency_key: crypto.randomUUID(), attempt_id: withdrawn });
  const resubmitted = await sent(author, { source_sha: sha });
  const page = await list(env.DB, author, {}, "secret");
  expect(page.ok && page.data.items.map((attempt) => attempt.attempt_id)).toEqual([
    correction.attempt_id,
    waiting,
    resubmitted.attempt_id,
  ]);
});
