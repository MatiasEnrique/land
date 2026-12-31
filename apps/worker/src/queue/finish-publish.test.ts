import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import {
  beforeWrite,
  claimAttempts,
  newSha,
  queueAttempt,
  readAttempt,
  readPublication,
  readReceipts,
  withTrigger,
} from "../../test/queue-fixture";
import {
  connect,
  createTeam,
  joinTeam,
  removeMember,
  revokeConnection,
} from "../../test/team-fixture";
import type { Actor } from "../auth/actor";
import type { AttemptTable, Evidence } from "../db/schema";
import { beginPublish } from "./begin-publish";
import { cancel } from "./cancel";
import { claim } from "./claim";
import { finishPublish } from "./finish-publish";
import type { FinishPublishInput } from "./finish-publish";
import { failure } from "./result";

type Report = Pick<FinishPublishInput, "outcome" | "evidence">;

const accepted: Report = { outcome: "accepted", evidence: "push_accepted" };
const rejected: Report = { outcome: "rejected", evidence: "push_rejected" };

const finish = (
  actor: Actor,
  publicationId: string,
  report: Report,
  { key = crypto.randomUUID(), database = env.DB }: { key?: string; database?: D1Database } = {},
) =>
  finishPublish(database, actor, {
    idempotency_key: key,
    publication_id: publicationId,
    ...report,
  });

/** Claim the attempts and authorize a publication with them. */
async function publish(holder: Actor, attemptIds: Array<string>, base = newSha()) {
  const publicationId = crypto.randomUUID();
  const result = await beginPublish(env.DB, holder, {
    idempotency_key: crypto.randomUUID(),
    publication_id: publicationId,
    base_sha: base,
    candidate_sha: newSha(),
    items: await claimAttempts(holder, attemptIds),
  });
  if (!result.ok) {
    throw new Error(`Could not publish: ${result.error.code}`);
  }
  return { publicationId, pending: result.data };
}

const queueMany = (author: Actor, size: number) =>
  Promise.all(Array.from({ length: size }, () => queueAttempt(author)));

const readAll = (teamId: string, attemptIds: Array<string>) =>
  Promise.all(attemptIds.map((attemptId) => readAttempt(teamId, attemptId)));

it.each<{ size: number; evidence: Evidence }>([
  { size: 100, evidence: "push_accepted" },
  { size: 3, evidence: "ancestor" },
])("integrates $size attempts with $evidence", async ({ size, evidence }) => {
  const holder = await joinTeam(await createTeam());
  const attemptIds = await queueMany(holder, size);
  const { publicationId, pending } = await publish(holder, attemptIds);
  const before = await readAll(holder.teamId, attemptIds);
  const result = await finish(holder, publicationId, { outcome: "accepted", evidence });
  expect(result).toEqual({ ok: true, data: { ...pending, outcome: "accepted" } });
  const publication = await readPublication(holder.teamId, publicationId);
  expect(publication).toMatchObject({
    outcome: "accepted",
    evidence,
    finished_by_grant_id: holder.grantId,
    finished_at: expect.any(Number),
  });
  expect(await readAll(holder.teamId, attemptIds)).toEqual(
    before.map((row) => ({
      ...row,
      state: "integrated",
      ended_at: publication?.finished_at,
      execution_id: publication?.execution_id,
    })),
  );
});

it.each<{ size: number; evidence: Evidence }>([
  { size: 100, evidence: "push_rejected" },
  { size: 3, evidence: "base_advanced" },
])("returns $size attempts to the queue with $evidence", async ({ size, evidence }) => {
  const holder = await joinTeam(await createTeam());
  const attemptIds = await queueMany(holder, size);
  const queued = await readAll(holder.teamId, attemptIds);
  const { publicationId, pending } = await publish(holder, attemptIds);
  const authorized = await readPublication(holder.teamId, publicationId);
  const result = await finish(holder, publicationId, { outcome: "rejected", evidence });
  expect(result).toEqual({ ok: true, data: { ...pending, outcome: "rejected" } });
  const publication = await readPublication(holder.teamId, publicationId);
  expect(publication).toEqual({
    ...authorized,
    outcome: "rejected",
    evidence,
    finished_by_grant_id: holder.grantId,
    finished_at: expect.any(Number),
    execution_id: expect.any(String),
  });
  // Same rows as before the claim: original SHA and dates, no claim and no publication.
  expect(await readAll(holder.teamId, attemptIds)).toEqual(
    queued.map((row) => ({ ...row, execution_id: publication?.execution_id })),
  );
});

it.each<Report>([
  { outcome: "accepted", evidence: "push_rejected" },
  { outcome: "accepted", evidence: "base_advanced" },
  { outcome: "rejected", evidence: "push_accepted" },
  { outcome: "rejected", evidence: "ancestor" },
])("does not conclude $outcome from $evidence", async (report) => {
  const holder = await joinTeam(await createTeam());
  const attemptId = await queueAttempt(holder);
  const { publicationId } = await publish(holder, [attemptId]);
  const before = await readPublication(holder.teamId, publicationId);
  expect(await finish(holder, publicationId, report)).toEqual(failure("insufficient_evidence"));
  expect(await readPublication(holder.teamId, publicationId)).toEqual(before);
  expect((await readAttempt(holder.teamId, attemptId))?.state).toBe("publishing");
});

it("lets any connection of the team recover a publication, however old it is", async () => {
  const holder = await joinTeam(await createTeam());
  const attemptId = await queueAttempt(holder);
  const { publicationId } = await publish(holder, [attemptId]);
  await env.DB.prepare("update publication set started_at = 0 where publication_id = ?")
    .bind(publicationId)
    .run();
  await revokeConnection(holder);
  const colleague = await joinTeam(holder.teamId);
  // Time alone releases nothing. The attempt waits for evidence.
  expect(
    await claim(env.DB, colleague, { idempotency_key: crypto.randomUUID(), attempt_id: attemptId }),
  ).toEqual(failure("unavailable"));
  expect((await readAttempt(holder.teamId, attemptId))?.state).toBe("publishing");
  const recovered = { outcome: "accepted", evidence: "ancestor" } as const;
  expect((await finish(colleague, publicationId, recovered)).ok).toBe(true);
  expect((await readPublication(holder.teamId, publicationId))?.finished_by_grant_id).toBe(
    colleague.grantId,
  );
});

it.each([
  { first: accepted, repeated: { outcome: "accepted", evidence: "ancestor" }, opposite: rejected },
  {
    first: rejected,
    repeated: { outcome: "rejected", evidence: "base_advanced" },
    opposite: accepted,
  },
] satisfies Array<{ first: Report; repeated: Report; opposite: Report }>)(
  "keeps the first outcome when it is $first.outcome",
  async ({ first, repeated, opposite }) => {
    const holder = await joinTeam(await createTeam());
    const attemptIds = await queueMany(holder, 2);
    const { publicationId } = await publish(holder, attemptIds);
    const original = await finish(holder, publicationId, first);
    const publication = await readPublication(holder.teamId, publicationId);
    const rows = await readAll(holder.teamId, attemptIds);
    const colleague = await connect(holder);
    expect(await finish(colleague, publicationId, first)).toEqual(original);
    expect(await finish(colleague, publicationId, repeated)).toEqual(original);
    expect(await finish(colleague, publicationId, opposite)).toEqual(failure("publication_closed"));
    expect(await readPublication(holder.teamId, publicationId)).toEqual(publication);
    expect(await readAll(holder.teamId, attemptIds)).toEqual(rows);
  },
);

it("does not let a late report touch the publication that rebuilt the candidate", async () => {
  const holder = await joinTeam(await createTeam());
  const base = newSha();
  const fast = await queueAttempt(holder);
  const [slow, companion] = [await queueAttempt(holder), await queueAttempt(holder)];
  // Both start from the same base. The first one lands, so the other cannot any more.
  const winner = await publish(holder, [fast], base);
  const loser = await publish(holder, [slow, companion], base);
  expect((await finish(holder, winner.publicationId, accepted)).ok).toBe(true);
  const advanced = { outcome: "rejected", evidence: "base_advanced" } as const;
  const lost = await finish(holder, loser.publicationId, advanced);
  expect(lost.ok).toBe(true);
  const old = await readPublication(holder.teamId, loser.publicationId);

  const rebuilt = await publish(holder, [companion, slow], winner.pending.candidate_sha);
  const rows = await readAll(holder.teamId, [slow, companion]);
  expect(rows.map((row) => row?.publication_id)).toEqual([
    rebuilt.publicationId,
    rebuilt.publicationId,
  ]);
  expect(await finish(holder, loser.publicationId, accepted)).toEqual(
    failure("publication_closed"),
  );
  expect(await finish(holder, loser.publicationId, rejected)).toEqual(lost);
  expect(await readAll(holder.teamId, [slow, companion])).toEqual(rows);
  expect(await readPublication(holder.teamId, loser.publicationId)).toEqual(old);
  expect((await finish(holder, rebuilt.publicationId, accepted)).ok).toBe(true);
});

it("lets an attempt be claimed or cancelled only after a rejection", async () => {
  const holder = await joinTeam(await createTeam());
  const [first, second] = [await queueAttempt(holder), await queueAttempt(holder)];
  const { publicationId } = await publish(holder, [first, second]);
  const withdraw = () =>
    cancel(env.DB, holder, { idempotency_key: crypto.randomUUID(), attempt_id: first });
  expect(await withdraw()).toEqual(failure("invalid_state"));
  await finish(holder, publicationId, rejected);
  expect((await withdraw()).ok).toBe(true);
  expect(await claimAttempts(holder, [second])).toHaveLength(1);
});

it("records one of two opposite concurrent outcomes", async () => {
  const holder = await joinTeam(await createTeam());
  const attemptIds = await queueMany(holder, 3);
  const { publicationId } = await publish(holder, attemptIds);
  const results = await Promise.all([
    finish(holder, publicationId, accepted),
    finish(await connect(holder), publicationId, rejected),
  ]);
  expect(results.filter((result) => result.ok)).toHaveLength(1);
  expect(results).toContainEqual(failure("publication_closed"));
  const states = (await readAll(holder.teamId, attemptIds)).map((row) => row?.state);
  expect(new Set(states)).toEqual(new Set([results[0].ok ? "integrated" : "queued"]));
});

it("replays its result and rejects the key with another report", async () => {
  const holder = await joinTeam(await createTeam());
  const attemptId = await queueAttempt(holder);
  const { publicationId } = await publish(holder, [attemptId]);
  const key = crypto.randomUUID();
  let winner: unknown;
  const database = beforeWrite(async () => {
    winner = await finish(holder, publicationId, rejected, { key });
  });
  const original = await finish(holder, publicationId, rejected, { key, database });
  expect(original.ok).toBe(true);
  expect(original).toEqual(winner);
  await claimAttempts(holder, [attemptId]);
  const row = await readAttempt(holder.teamId, attemptId);
  expect(await finish(holder, publicationId, rejected, { key })).toEqual(original);
  expect(await finish(holder, publicationId, accepted, { key })).toEqual(failure("key_reused"));
  expect(await readAttempt(holder.teamId, attemptId)).toEqual(row);
});

it("treats unknown publications and those of other teams alike", async () => {
  const holder = await joinTeam(await createTeam());
  const stranger = await joinTeam(await createTeam());
  const { publicationId } = await publish(holder, await queueMany(holder, 1));
  expect(await finish(stranger, publicationId, accepted)).toEqual(failure("not_found"));
  expect(await finish(holder, crypto.randomUUID(), accepted)).toEqual(failure("not_found"));
  expect((await readPublication(holder.teamId, publicationId))?.outcome).toBe("pending");
});

it.each([
  { name: "member", revoke: removeMember },
  { name: "connection", revoke: revokeConnection },
])("denies a $name removed before or during the request", async ({ revoke }) => {
  const holder = await joinTeam(await createTeam());
  const attemptId = await queueAttempt(holder);
  const { publicationId } = await publish(holder, [attemptId]);
  const row = await readAttempt(holder.teamId, attemptId);
  const database = beforeWrite(() => revoke(holder));
  expect(await finish(holder, publicationId, accepted, { database })).toEqual(failure("forbidden"));
  expect(await finish(holder, publicationId, accepted)).toEqual(failure("forbidden"));
  expect((await readPublication(holder.teamId, publicationId))?.outcome).toBe("pending");
  expect(await readAttempt(holder.teamId, attemptId)).toEqual(row);
});

const reports = [accepted, rejected];
const damages: Array<{
  name: string;
  change: (middle: AttemptTable, other: AttemptTable) => string;
}> = [
  {
    name: "an attempt left the publication",
    change: (middle) =>
      `update attempt set state = 'queued', publication_id = null
         where attempt_id = '${middle.attempt_id}'`,
  },
  {
    name: "an attempt no longer exists",
    change: (middle) => `delete from attempt where attempt_id = '${middle.attempt_id}'`,
  },
  {
    name: "an attempt belongs to another publication",
    change: (middle, other) =>
      `update attempt set publication_id = '${other.publication_id}'
         where attempt_id = '${middle.attempt_id}'`,
  },
  {
    name: "a foreign attempt is linked",
    change: (_, other) =>
      `update attempt set publication_id = new.publication_id
         where attempt_id = '${other.attempt_id}'`,
  },
];

it.each(
  reports.flatMap((report) => damages.map((damage) => ({ ...damage, report, as: report.outcome }))),
)("reverts all 100 when $name and it is $as", async ({ change, report }) => {
  const holder = await joinTeam(await createTeam());
  const [middle, other] = [await queueAttempt(holder), await queueAttempt(holder)];
  const attemptIds = [...(await queueMany(holder, 49)), middle, ...(await queueMany(holder, 50))];
  const { publicationId } = await publish(holder, attemptIds);
  await publish(holder, [other]);
  const publication = await readPublication(holder.teamId, publicationId);
  const rows = await readAll(holder.teamId, [...attemptIds, other]);
  const tampered = rows.find((row) => row?.attempt_id === middle);
  const foreign = rows.find((row) => row?.attempt_id === other);
  if (!tampered || !foreign) {
    throw new Error("Missing attempts");
  }
  await withTrigger("after update of outcome on publication", change(tampered, foreign), () =>
    expect(finish(holder, publicationId, report)).rejects.toThrow("CHECK constraint failed"),
  );
  expect(await readPublication(holder.teamId, publicationId)).toEqual(publication);
  expect(await readAll(holder.teamId, [...attemptIds, other])).toEqual(rows);
  expect(await readReceipts(holder.teamId, "finish_publish")).toEqual([]);
  expect((await finish(holder, publicationId, report)).ok).toBe(true);
});
