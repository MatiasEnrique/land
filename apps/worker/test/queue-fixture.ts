import { env } from "cloudflare:workers";
import type { Actor } from "../src/auth/actor";
import type { AttemptTable, PublicationTable } from "../src/db/schema";
import { claim } from "../src/queue/claim";

export function newSha() {
  return crypto.randomUUID().replaceAll("-", "").padEnd(40, "0");
}

/** Insert a queued attempt in D1 without going through `submit`. */
export async function queueAttempt(author: Actor, values: Partial<AttemptTable> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const attemptId = values.attempt_id ?? crypto.randomUUID();
  const row: Partial<AttemptTable> = {
    team_id: author.teamId,
    attempt_id: attemptId,
    implementation_id: crypto.randomUUID(),
    attempt_number: 1,
    author_id: author.userId,
    repo: "github.com/equipo/proyecto",
    source_ref: "refs/heads/cambio",
    source_sha: newSha(),
    target_ref: "refs/heads/main",
    first_queued_at: now,
    queued_at: now,
    state: "queued",
    execution_id: crypto.randomUUID(),
    ...values,
  };
  const columns = Object.keys(row);
  await env.DB.prepare(
    `insert into attempt (${columns.join(", ")}) values (${columns.map(() => "?").join(", ")})`,
  )
    .bind(...Object.values(row))
    .run();
  return attemptId;
}

export function readAttempt(teamId: string, attemptId: string) {
  return env.DB.prepare("select * from attempt where team_id = ? and attempt_id = ?")
    .bind(teamId, attemptId)
    .first<AttemptTable>();
}

export function readPublication(teamId: string, publicationId: string) {
  return env.DB.prepare("select * from publication where team_id = ? and publication_id = ?")
    .bind(teamId, publicationId)
    .first<PublicationTable>();
}

/** Move the expiry of a claim to `seconds` from the current D1 time. */
export async function setClaimExpiry(teamId: string, attemptId: string, seconds: number) {
  await env.DB.prepare(
    "update attempt set expires_at = unixepoch() + ? where team_id = ? and attempt_id = ?",
  )
    .bind(seconds, teamId, attemptId)
    .run();
}

export interface Claimed {
  attempt_id: string;
  claim_id: string;
}

/** Queue an attempt and claim it. */
export async function holdClaim(holder: Actor, values: Partial<AttemptTable> = {}) {
  return claimAttempt(holder, await queueAttempt(holder, values));
}

export async function claimAttempt(holder: Actor, attemptId: string): Promise<Claimed> {
  const result = await claim(env.DB, holder, {
    idempotency_key: crypto.randomUUID(),
    attempt_id: attemptId,
  });
  if (!result.ok) {
    throw new Error(`Could not claim: ${result.error.code}`);
  }
  return { attempt_id: attemptId, claim_id: result.data.claim_id };
}

/** Claim the attempts and return the pairs `begin_publish` takes, in the same order. */
export function claimAttempts(holder: Actor, attemptIds: Array<string>) {
  return Promise.all(attemptIds.map((attemptId) => claimAttempt(holder, attemptId)));
}

/** Whether each result recorded for an operation in a team is a success. */
export async function readReceipts(teamId: string, operation: string) {
  const { results } = await env.DB.prepare(
    "select result_json ->> '$.ok' as ok from receipt where team_id = ? and operation = ?",
  )
    .bind(teamId, operation)
    .all<{ ok: number }>();
  return results.map((row) => row.ok === 1);
}

/** Local D1 that runs `hook` once, just before an operation writes. */
export function beforeWrite<T>(hook: () => Promise<T>): D1Database {
  let pending = true;
  return {
    prepare: (query) => env.DB.prepare(query),
    exec: (query) => env.DB.exec(query),
    dump: () => env.DB.dump(),
    withSession: (constraint) => env.DB.withSession(constraint),
    batch: async (statements) => {
      if (pending) {
        pending = false;
        await hook();
      }
      return env.DB.batch(statements);
    },
  };
}

/** Repeat `trial` until D1 stayed in the same second, to check a time limit exactly. */
export async function inOneSecond<T>(trial: (now: number) => Promise<T>): Promise<T> {
  const now = await readTime();
  const result = await trial(now);
  return now === (await readTime()) ? result : inOneSecond(trial);
}

async function readTime() {
  return (await env.DB.prepare("select unixepoch() as now").first<number>("now")) ?? 0;
}

/** Run `body` while a trigger tampers with rows between the statements of a batch. */
export async function withTrigger<T>(event: string, change: string, body: () => Promise<T>) {
  await env.DB.prepare(`create trigger tamper ${event} begin ${change}; end`).run();
  try {
    return await body();
  } finally {
    await env.DB.prepare("drop trigger tamper").run();
  }
}

/** Move queued attempts to a new publication in D1, without claims or `begin_publish`. */
export async function publishAttempts(
  { teamId, grantId }: Actor,
  attemptIds: Array<string>,
  accepted: boolean,
) {
  const publicationId = crypto.randomUUID();
  const items = attemptIds.map((id) => ({ attempt_id: id, claim_id: crypto.randomUUID() }));
  await env.DB.batch([
    env.DB.prepare(
      `insert into publication
       select team_id, ?, repo, target_ref, ?, ?, 'squash', ?, ?, ?, unixepoch(),
         ${accepted ? "'accepted', unixepoch(), 'test-grant', 'push_accepted'" : "'pending', null, null, null"}
       from attempt where team_id = ? and attempt_id = ?`,
    ).bind(
      publicationId,
      newSha(),
      newSha(),
      grantId,
      crypto.randomUUID(),
      JSON.stringify(items),
      teamId,
      attemptIds[0],
    ),
    env.DB.prepare(
      `update attempt set
         ${accepted ? "state = 'integrated', ended_at = unixepoch()" : "state = 'publishing'"},
         publication_id = ?
       where team_id = ? and attempt_id in (select value from json_each(?))`,
    ).bind(publicationId, teamId, JSON.stringify(attemptIds)),
  ]);
  return publicationId;
}
