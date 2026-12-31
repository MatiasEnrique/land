import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import {
  claimAttempts,
  inOneSecond,
  newSha,
  queueAttempt,
  readAttempt,
  readPublication,
} from "../../test/queue-fixture";
import { createTeam, joinTeam } from "../../test/team-fixture";
import type { Actor } from "../auth/actor";
import type { AttemptTable } from "../db/schema";
import { beginPublish } from "./begin-publish";
import { claim } from "./claim";
import { finishPublish } from "./finish-publish";
import { purgeHistory } from "./purge";
import { failure } from "./result";

const DAY = 24 * 60 * 60;
const HISTORY = 90 * DAY;
const nothing = { receipts: 0, attempts: 0, publications: 0, rate_limits: 0, connections: 0 };

// The purge covers every team, so each test starts without the rows of the previous one.
beforeEach(async () => {
  await env.DB.batch(
    ["attempt", "publication", "receipt", "rate_limit", "connection"].map((table) =>
      env.DB.prepare(`delete from ${table}`),
    ),
  );
});

const closeAttempt = (author: Actor, endedAt: number, values: Partial<AttemptTable> = {}) =>
  queueAttempt(author, {
    state: "conflict",
    reason: "merge_conflict",
    ended_at: endedAt,
    ...values,
  });

const count = async (table: string) =>
  (await env.DB.prepare(`select count(*) as total from ${table}`).first<number>("total")) ?? 0;

async function publish(holder: Actor, attemptIds: Array<string>) {
  const publicationId = crypto.randomUUID();
  const result = await beginPublish(env.DB, holder, {
    idempotency_key: crypto.randomUUID(),
    publication_id: publicationId,
    base_sha: newSha(),
    candidate_sha: newSha(),
    items: await claimAttempts(holder, attemptIds),
  });
  if (!result.ok) {
    throw new Error(`Could not publish: ${result.error.code}`);
  }
  return publicationId;
}

const finish = (holder: Actor, publicationId: string, outcome: "accepted" | "rejected") =>
  finishPublish(env.DB, holder, {
    idempotency_key: crypto.randomUUID(),
    publication_id: publicationId,
    outcome,
    evidence: outcome === "accepted" ? "push_accepted" : "push_rejected",
  });

const insert = (query: string, key: string, time: number) =>
  env.DB.prepare(query).bind(key, time).run();

/** Move every close of the team `seconds` into the past. */
async function age(teamId: string, seconds: number) {
  await env.DB.batch(
    [
      "update attempt set ended_at = ended_at - ? where team_id = ? and ended_at is not null",
      "update publication set finished_at = finished_at - ? where team_id = ? and finished_at is not null",
    ].map((query) => env.DB.prepare(query).bind(seconds, teamId)),
  );
}

it("deletes each kind of row at its exact second", async () => {
  const author = await joinTeam(await createTeam());
  await env.DB.prepare("update connection set created_at = 0").run();
  const purge = await inOneSecond(async (now) => {
    await env.DB.batch(
      ["receipt", "rate_limit", "attempt"].map((table) => env.DB.prepare(`delete from ${table}`)),
    );
    await env.DB.prepare("delete from connection where authorized_at is null").run();
    const receipt = `insert into receipt values ('t', 'g', 'claim', ?1, 'h', '{"ok":true}', 0, ?2)`;
    await insert(receipt, "expired", now);
    await insert(receipt, "kept", now + 1);
    await insert("insert into rate_limit values (?1, 1, ?2)", "expired", now);
    await insert("insert into rate_limit values (?1, 1, ?2)", "kept", now + 1);
    const connection = `insert into connection
      (connection_id, team_id, user_id, membership_id, client_id, created_at)
      values (?1, 't', 'u', 'm', 'c', ?2)`;
    await insert(connection, "abandoned", now - DAY - 1);
    await insert(connection, "waiting", now - DAY);
    const old = await closeAttempt(author, now - HISTORY - 1);
    const kept = await closeAttempt(author, now - HISTORY);
    return { old, kept, counts: await purgeHistory(env.DB, 100) };
  });
  expect(purge.counts).toEqual({
    receipts: 1,
    attempts: 1,
    publications: 0,
    rate_limits: 1,
    connections: 1,
  });
  expect(await readAttempt(author.teamId, purge.old)).toBeNull();
  expect(await readAttempt(author.teamId, purge.kept)).not.toBeNull();
  const { results } = await env.DB.prepare(
    `select idempotency_key as id from receipt union all select key from rate_limit
     union all select connection_id from connection where authorized_at is null`,
  ).all<{ id: string }>();
  expect(results.map((row) => row.id)).toEqual(["kept", "kept", "waiting"]);
  // An authorized connection stays, however old it is.
  expect(await count("connection")).toBe(2);
});

it("deletes a lineage whole, only when its last attempt is old and closed", async () => {
  const author = await joinTeam(await createTeam());
  const old = Math.floor(Date.now() / 1000) - HISTORY - DAY;
  const recent = old + 2 * DAY;
  async function lineage(last: Partial<AttemptTable>) {
    const implementation_id = crypto.randomUUID();
    const first = await closeAttempt(author, old, { implementation_id });
    const second = await closeAttempt(author, old, {
      implementation_id,
      attempt_number: 2,
      retry_of: first,
    });
    const third = await queueAttempt(author, {
      implementation_id,
      attempt_number: 3,
      retry_of: second,
      ...last,
    });
    return [first, second, third];
  }
  const closed = await lineage({ state: "cancelled", ended_at: old });
  const kept = [
    ...(await lineage({ state: "cancelled", ended_at: recent })),
    ...(await lineage({ state: "queued" })),
    ...(await lineage({
      state: "claimed",
      claim_id: "claim",
      claimed_by_grant_id: author.grantId,
      expires_at: 0,
      policy: "squash",
    })),
  ];
  expect(await purgeHistory(env.DB, 100)).toEqual({ ...nothing, attempts: 3 });
  expect(await purgeHistory(env.DB, 100)).toEqual(nothing);
  const left = await Promise.all(
    [...closed, ...kept].map((attemptId) => readAttempt(author.teamId, attemptId)),
  );
  expect(left.map((row) => row !== null)).toEqual([
    ...closed.map(() => false),
    ...kept.map(() => true),
  ]);
});

it("deletes an accepted publication after its last attempt", async () => {
  const holder = await joinTeam(await createTeam());
  const attemptIds = [await queueAttempt(holder), await queueAttempt(holder)];
  const publicationId = await publish(holder, attemptIds);
  await finish(holder, publicationId, "accepted");
  await age(holder.teamId, HISTORY + DAY);
  // One implementation per call. The publication waits for the other one.
  expect(await purgeHistory(env.DB, 1)).toEqual({ ...nothing, attempts: 1 });
  expect(await readPublication(holder.teamId, publicationId)).not.toBeNull();
  expect(await purgeHistory(env.DB, 1)).toEqual({ ...nothing, attempts: 1, publications: 1 });
  expect(await purgeHistory(env.DB, 1)).toEqual(nothing);
});

it("keeps a rejected publication while an attempt of its candidate is retained", async () => {
  const holder = await joinTeam(await createTeam());
  const attemptId = await queueAttempt(holder);
  const publicationId = await publish(holder, [attemptId]);
  await finish(holder, publicationId, "rejected");
  await age(holder.teamId, HISTORY + DAY);
  expect(await purgeHistory(env.DB, 100)).toEqual(nothing);
  // The retained row still answers a late confirmation.
  expect(await finish(holder, publicationId, "accepted")).toEqual(failure("publication_closed"));
  await env.DB.prepare(
    "update attempt set state = 'cancelled', ended_at = unixepoch() - ? where attempt_id = ?",
  )
    .bind(HISTORY + DAY, attemptId)
    .run();
  expect(await purgeHistory(env.DB, 100)).toEqual({ ...nothing, attempts: 1, publications: 1 });
});

it("never touches a pending publication nor the corrected conflicts behind it", async () => {
  const holder = await joinTeam(await createTeam());
  const implementation_id = crypto.randomUUID();
  const conflicted = await closeAttempt(holder, 1, { implementation_id });
  const attemptId = await queueAttempt(holder, {
    implementation_id,
    attempt_number: 2,
    retry_of: conflicted,
    first_queued_at: 0,
    queued_at: 0,
  });
  const publicationId = await publish(holder, [attemptId]);
  await env.DB.prepare("update publication set started_at = 0").run();
  expect(await purgeHistory(env.DB, 100)).toEqual(nothing);
  expect((await finish(holder, publicationId, "accepted")).ok).toBe(true);
  expect(await purgeHistory(env.DB, 100)).toEqual(nothing);
  expect((await readAttempt(holder.teamId, attemptId))?.state).toBe("integrated");
});

it("keeps replaying a receipt after the history it names was purged", async () => {
  const holder = await joinTeam(await createTeam());
  const attemptId = await queueAttempt(holder);
  const request = { idempotency_key: crypto.randomUUID(), attempt_id: attemptId };
  const original = await claim(env.DB, holder, request);
  await env.DB.prepare(
    `update attempt set state = 'cancelled', ended_at = 1, claim_id = null,
       claimed_by_grant_id = null, expires_at = null, policy = null where attempt_id = ?`,
  )
    .bind(attemptId)
    .run();
  expect(await purgeHistory(env.DB, 100)).toEqual({ ...nothing, attempts: 1 });
  expect(await claim(env.DB, holder, request)).toEqual(original);
});

it("bounds every call and rejects a limit that is not a positive integer", async () => {
  await env.DB.batch(
    Array.from({ length: 5 }, (_, index) =>
      env.DB.prepare("insert into rate_limit values (?, 1, 0)").bind(`key-${index}`),
    ),
  );
  for (const limit of [0, -1, 1.5]) {
    await expect(purgeHistory(env.DB, limit)).rejects.toThrow(RangeError);
  }
  expect((await purgeHistory(env.DB, 2)).rate_limits).toBe(2);
  expect((await purgeHistory(env.DB, 2)).rate_limits).toBe(2);
  expect((await purgeHistory(env.DB, 2)).rate_limits).toBe(1);
  expect(await count("rate_limit")).toBe(0);
});
