import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Actor } from "../src/auth/actor";
import { approve } from "../src/queue/approve";
import { beginPublish } from "../src/queue/begin-publish";
import { cancel } from "../src/queue/cancel";
import { claim } from "../src/queue/claim";
import { conflict } from "../src/queue/conflict";
import { finishPublish } from "../src/queue/finish-publish";
import { purgeHistory } from "../src/queue/purge";
import { release } from "../src/queue/release";
import { renew } from "../src/queue/renew";
import { failure } from "../src/queue/result";
import { submit } from "../src/queue/submit";
import {
  beforeWrite,
  claimAttempt,
  holdClaim,
  inOneSecond,
  newSha,
  queueAttempt,
  readAttempt,
  setClaimExpiry,
} from "./queue-fixture";
import type { Claimed } from "./queue-fixture";
import { connect, createTeam, joinAsAdmin, joinTeam, setRole } from "./team-fixture";

type Run<T> = (database: D1Database) => Promise<T>;

const newKey = () => ({ idempotency_key: crypto.randomUUID() });
const joinNewTeam = async () => joinTeam(await createTeam());
const conflicted = (author: Actor, endedAt: number) =>
  queueAttempt(author, { state: "conflict", reason: "merge_conflict", ended_at: endedAt });

function newVersion() {
  return {
    ...newKey(),
    repo: "github.com/equipo/proyecto",
    source_ref: "refs/heads/cambio",
    source_sha: newSha(),
    target_ref: "refs/heads/main",
  };
}

function newCandidate(items: Array<Claimed>) {
  return {
    ...newKey(),
    publication_id: crypto.randomUUID(),
    base_sha: newSha(),
    candidate_sha: newSha(),
    items,
  };
}

function report(publicationId: string, accepted: boolean) {
  return {
    ...newKey(),
    publication_id: publicationId,
    ...(accepted
      ? ({ outcome: "accepted", evidence: "push_accepted" } as const)
      : ({ outcome: "rejected", evidence: "base_advanced" } as const)),
  };
}

function holdClaims(holder: Actor, count = 3) {
  return Promise.all(Array.from({ length: count }, () => holdClaim(holder)));
}

/** Leave three attempts in a pending publication. */
async function publish(holder: Actor) {
  const input = newCandidate(await holdClaims(holder));
  expect(await beginPublish(env.DB, holder, input)).toMatchObject({ ok: true });
  return input;
}

async function statesOf(teamId: string) {
  const { results } = await env.DB.prepare(
    "select state from attempt where team_id = ? order by attempt_number",
  )
    .bind(teamId)
    .all<{ state: string }>();
  return results.map(({ state }) => state);
}

/** Every implementation has one open attempt at most, and pending publications have theirs. */
async function expectConsistent(teamId: string) {
  const { results } = await env.DB.prepare(
    `select implementation_id as id from attempt
     where team_id = ?1 and state in ('queued', 'claimed', 'publishing')
     group by implementation_id having count(*) > 1
     union all
     select publication_id from publication
     where team_id = ?1 and outcome = 'pending' and json_array_length(items_json) <> (
       select count(*) from json_each(items_json) as item
       join attempt on attempt.team_id = publication.team_id
         and attempt.attempt_id = item.value ->> 'attempt_id'
         and attempt.publication_id = publication.publication_id
         and attempt.state = 'publishing'
     )
     union all
     select attempt_id from attempt
     where team_id = ?1 and state = 'publishing' and not exists (
       select 1 from publication, json_each(publication.items_json) as item
       where publication.team_id = attempt.team_id
         and publication.publication_id = attempt.publication_id
         and publication.outcome = 'pending'
         and item.value ->> 'attempt_id' = attempt.attempt_id
     )
     union all
     select attempt_id from attempt
     where team_id = ?1 and queue = 'review' and state in ('publishing', 'integrated')`,
  )
    .bind(teamId)
    .all();
  expect(results).toEqual([]);
}

const orders = ["first", "second", "neither"] as const;
type Order = (typeof orders)[number];

/** Run two writes that already looked for their receipts, in a fixed order or at once. */
async function race<A, B>(ahead: Order, first: Run<A>, second: Run<B>): Promise<[A, B]> {
  if (ahead === "neither") {
    return Promise.all([first(env.DB), second(env.DB)]);
  }
  if (ahead === "second") {
    const [b, a] = await race("first", second, first);
    return [a, b];
  }
  const results: Array<A> = [];
  const last = await second(beforeWrite(async () => void results.push(await first(env.DB))));
  const [result] = results;
  if (result === undefined) {
    throw new Error("The second write did not reach D1");
  }
  return [result, last];
}

/** Exactly one succeeds. With a fixed order, it is the one that goes ahead. */
function expectOneWinner(ahead: Order, first: { ok: boolean }, second: { ok: boolean }) {
  expect(first.ok).toBe(!second.ok);
  if (ahead !== "neither") {
    expect(first.ok).toBe(ahead === "first");
  }
}

describe.each(orders)("two writes when %s goes ahead", (ahead) => {
  it("cancels one attempt of a batch or publishes them all", async () => {
    const actor = await joinNewTeam();
    const input = newCandidate(await holdClaims(actor));
    const cancelled = input.items[1]?.attempt_id ?? "";
    const [cancellation, publication] = await race(
      ahead,
      (database) => cancel(database, actor, { ...newKey(), attempt_id: cancelled }),
      (database) => beginPublish(database, actor, input),
    );
    expectOneWinner(ahead, cancellation, publication);
    expect(cancellation.ok ? publication : cancellation).toEqual(
      failure(cancellation.ok ? "claims_not_current" : "invalid_state"),
    );
    const states = await Promise.all(
      input.items.map(async ({ attempt_id: id }) => (await readAttempt(actor.teamId, id))?.state),
    );
    expect(states).toEqual(
      cancellation.ok
        ? ["claimed", "cancelled", "claimed"]
        : ["publishing", "publishing", "publishing"],
    );
    await expectConsistent(actor.teamId);
  });

  it("gives one usable claim", async () => {
    const actor = await joinNewTeam();
    const other = await connect(actor);
    const attemptId = await queueAttempt(actor);
    const claimAs = (holder: Actor) => (database: D1Database) =>
      claim(database, holder, { ...newKey(), attempt_id: attemptId });
    const [mine, theirs] = await race(ahead, claimAs(actor), claimAs(other));
    expectOneWinner(ahead, mine, theirs);
    expect(mine.ok ? theirs : mine).toEqual(failure("unavailable"));
    const [holder, won] = mine.ok ? [actor, mine] : [other, theirs];
    const pair = { attempt_id: attemptId, claim_id: won.ok ? won.data.claim_id : "" };
    expect(await release(env.DB, holder, { ...newKey(), ...pair })).toMatchObject({ ok: true });
  });

  it.each([
    ["renews a claim in its last second", 1],
    ["reassigns a claim that just expired", 0],
  ])("%s", async (_name, seconds) => {
    const actor = await joinNewTeam();
    const other = await connect(actor);
    const { held, renewed, claimed, stored } = await inOneSecond(async () => {
      const held = await holdClaim(actor);
      await setClaimExpiry(actor.teamId, held.attempt_id, seconds);
      const [renewed, claimed] = await race(
        ahead,
        (database) => renew(database, actor, { ...newKey(), ...held }),
        (database) => claim(database, other, { ...newKey(), attempt_id: held.attempt_id }),
      );
      return { held, renewed, claimed, stored: await readAttempt(actor.teamId, held.attempt_id) };
    });
    if (seconds === 1) {
      expect(renewed).toMatchObject({ ok: true });
      expect(claimed).toEqual(failure("unavailable"));
      expect(stored).toMatchObject({ claim_id: held.claim_id, claimed_by_grant_id: actor.grantId });
    } else {
      expect(renewed).toEqual(failure("claim_lost"));
      expect(claimed).toMatchObject({ ok: true, data: { claim_id: stored?.claim_id } });
      expect(stored?.claimed_by_grant_id).toBe(other.grantId);
    }
  });

  it("approves a change or withdraws it from review", async () => {
    const reviewer = await joinAsAdmin(await createTeam());
    const author = await joinTeam(reviewer.teamId);
    const attemptId = await queueAttempt(author, { queue: "review" });
    const pair = await claimAttempt(reviewer, attemptId);
    const [approved, cancelled] = await race(
      ahead,
      (database) => approve(database, reviewer, { ...newKey(), ...pair }),
      (database) => cancel(database, author, { ...newKey(), attempt_id: attemptId }),
    );
    // The author can also withdraw what is already approved.
    expect(cancelled).toMatchObject({ ok: true });
    if (ahead !== "neither") {
      expect(approved.ok).toBe(ahead === "first");
    }
    expect(approved.ok || approved).toEqual(approved.ok || failure("claim_lost"));
    expect(await readAttempt(reviewer.teamId, attemptId)).toMatchObject({
      queue: approved.ok ? "merge" : "review",
      state: "cancelled",
    });
  });

  it("keeps one verdict of two about the same review", async () => {
    const reviewer = await joinAsAdmin(await createTeam());
    const pair = await holdClaim(reviewer, { queue: "review" });
    const reason = "changes_requested" as const;
    const [approved, returned] = await race(
      ahead,
      (database) => approve(database, reviewer, { ...newKey(), ...pair }),
      (database) => conflict(database, reviewer, { ...newKey(), ...pair, reason }),
    );
    expectOneWinner(ahead, approved, returned);
    expect(approved.ok ? returned : approved).toEqual(failure("claim_lost"));
    expect(await readAttempt(reviewer.teamId, pair.attempt_id)).toMatchObject(
      approved.ok
        ? { queue: "merge", state: "queued", reason: null }
        : { queue: "review", state: "conflict", reason },
    );
  });

  it("keeps one correction of a conflict", async () => {
    const actor = await joinNewTeam();
    const other = await connect(actor);
    const retryOf = await conflicted(actor, Math.floor(Date.now() / 1000));
    const [mine, theirs] = await race(
      ahead,
      (database) => submit(database, actor, { ...newVersion(), retry_of: retryOf }),
      (database) => submit(database, other, { ...newVersion(), retry_of: retryOf }),
    );
    expectOneWinner(ahead, mine, theirs);
    expect(mine.ok ? theirs : mine).toEqual(failure("invalid_retry"));
    expect(await statesOf(actor.teamId)).toEqual(["conflict", "queued"]);
  });

  it("answers the same to a repeated key and rejects it for another input", async () => {
    const actor = await joinNewTeam();
    const input = newVersion();
    const same = await race(
      ahead,
      (database) => submit(database, actor, input),
      (database) => submit(database, actor, input),
    );
    expect(same[0]).toMatchObject({ ok: true, data: { created: true } });
    expect(same[1]).toEqual(same[0]);

    const key = newKey();
    const [first, second] = await race(
      ahead,
      (database) => submit(database, actor, { ...newVersion(), ...key }),
      (database) => submit(database, actor, { ...newVersion(), ...key }),
    );
    expectOneWinner(ahead, first, second);
    expect(first.ok ? second : first).toEqual(failure("key_reused"));
    expect(await statesOf(actor.teamId)).toEqual(["queued", "queued"]);
  });

  it("closes a publication with one of two opposite reports", async () => {
    const actor = await joinNewTeam();
    const other = await connect(actor);
    const { publication_id: id } = await publish(actor);
    const [accepted, rejected] = await race(
      ahead,
      (database) => finishPublish(database, actor, report(id, true)),
      (database) => finishPublish(database, other, report(id, false)),
    );
    expectOneWinner(ahead, accepted, rejected);
    expect(accepted.ok ? rejected : accepted).toEqual(failure("publication_closed"));
    const state = accepted.ok ? "integrated" : "queued";
    expect(await statesOf(actor.teamId)).toEqual([state, state, state]);
    expect(await finishPublish(env.DB, actor, report(id, accepted.ok))).toEqual(
      accepted.ok ? accepted : rejected,
    );
  });

  it("corrects an old conflict or deletes it, never half of its history", async () => {
    const actor = await joinNewTeam();
    const retryOf = await conflicted(actor, 1);
    const input = { ...newVersion(), retry_of: retryOf };
    const [corrected] = await race(ahead, (database) => submit(database, actor, input), purge);
    if (ahead !== "neither") {
      expect(corrected.ok).toBe(ahead === "first");
    }
    expect(corrected.ok || corrected).toEqual(corrected.ok || failure("not_found"));
    expect(await statesOf(actor.teamId)).toEqual(corrected.ok ? ["conflict", "queued"] : []);
    expect(await submit(env.DB, actor, input)).toEqual(corrected);
  });
});

/**
 * Every write: how to prepare it, how many statements it sends and the states that it leaves.
 * Statements are its mutations, the deletion of an expired receipt and the new receipt.
 */
const writes: Array<{
  name: string;
  operation: string;
  statements: number;
  states: Array<string>;
  prepare: (actor: Actor, key: { idempotency_key: string }) => Promise<Run<{ ok: boolean }>>;
}> = [
  {
    name: "submit",
    operation: "submit",
    statements: 3,
    states: ["queued"],
    prepare: async (actor, key) => {
      const input = { ...newVersion(), ...key };
      return (database) => submit(database, actor, input);
    },
  },
  {
    name: "a correction",
    operation: "submit",
    statements: 3,
    states: ["conflict", "queued"],
    prepare: async (actor, key) => {
      const retryOf = await conflicted(actor, Math.floor(Date.now() / 1000));
      const input = { ...newVersion(), ...key, retry_of: retryOf };
      return (database) => submit(database, actor, input);
    },
  },
  {
    name: "claim",
    operation: "claim",
    statements: 3,
    states: ["claimed"],
    prepare: async (actor, key) => {
      const input = { ...key, attempt_id: await queueAttempt(actor) };
      return (database) => claim(database, actor, input);
    },
  },
  {
    name: "renew",
    operation: "renew",
    statements: 3,
    states: ["claimed"],
    prepare: async (actor, key) => {
      const input = { ...key, ...(await holdClaim(actor)) };
      return (database) => renew(database, actor, input);
    },
  },
  {
    name: "release",
    operation: "release",
    statements: 3,
    states: ["queued"],
    prepare: async (actor, key) => {
      const input = { ...key, ...(await holdClaim(actor)) };
      return (database) => release(database, actor, input);
    },
  },
  {
    name: "cancel",
    operation: "cancel",
    statements: 3,
    states: ["cancelled"],
    prepare: async (actor, key) => {
      const input = { ...key, attempt_id: await queueAttempt(actor) };
      return (database) => cancel(database, actor, input);
    },
  },
  {
    name: "approve",
    operation: "approve",
    statements: 3,
    states: ["queued"],
    prepare: async (actor, key) => {
      await setRole(actor, "admin");
      const input = { ...key, ...(await holdClaim(actor, { queue: "review" })) };
      return (database) => approve(database, actor, input);
    },
  },
  {
    name: "conflict",
    operation: "conflict",
    statements: 3,
    states: ["conflict"],
    prepare: async (actor, key) => {
      const input = { ...key, ...(await holdClaim(actor)), reason: "merge_conflict" as const };
      return (database) => conflict(database, actor, input);
    },
  },
  {
    name: "begin_publish",
    operation: "begin_publish",
    statements: 4,
    states: ["publishing", "publishing", "publishing"],
    prepare: async (actor, key) => {
      const input = { ...newCandidate(await holdClaims(actor)), ...key };
      return (database) => beginPublish(database, actor, input);
    },
  },
  {
    name: "an accepted publication",
    operation: "finish_publish",
    statements: 4,
    states: ["integrated", "integrated", "integrated"],
    prepare: async (actor, key) => {
      const input = { ...report((await publish(actor)).publication_id, true), ...key };
      return (database) => finishPublish(database, actor, input);
    },
  },
  {
    name: "a rejected publication",
    operation: "finish_publish",
    statements: 4,
    states: ["queued", "queued", "queued"],
    prepare: async (actor, key) => {
      const input = { ...report((await publish(actor)).publication_id, false), ...key };
      return (database) => finishPublish(database, actor, input);
    },
  },
];

const tables = ["attempt", "publication", "receipt", "connection", "rate_limit"];

async function snapshot() {
  const selects = tables.map((table) => env.DB.prepare(`select * from ${table} order by rowid`));
  return (await env.DB.batch(selects)).map(({ results }) => results);
}

/** Local D1 whose batches go through `batch`. */
function withBatch(batch: D1Database["batch"]) {
  const database = beforeWrite(() => Promise.resolve());
  database.batch = batch;
  return database;
}

const purge = (database: D1Database) => purgeHistory(database, 1000);

/** Local D1 that applies the batch and loses the answer. */
const losingAnswers = withBatch(async (statements) => {
  await env.DB.batch(statements);
  throw new Error("answer lost");
});

/** Make each statement fail while it runs, after the previous ones, and expect no changes. */
async function expectAllOrNothing(run: Run<unknown>, size: number) {
  const before = await snapshot();
  for (let index = 0; index < size; index += 1) {
    const failing = withBatch((statements) => {
      expect(statements).toHaveLength(size);
      const broken = env.DB.prepare("select json(?)").bind("invalid");
      return env.DB.batch(statements.with(index, broken));
    });
    await expect(run(failing)).rejects.toThrow(/malformed JSON/i);
    expect(await snapshot()).toEqual(before);
  }
}

/** Leave an expired receipt with the key that the write is going to use. */
function expireReceipt({ teamId, grantId }: Actor, operation: string, key: string) {
  return env.DB.prepare(`insert into receipt values (?, ?, ?, ?, 'old', '{"ok":false}', 0, 1)`)
    .bind(teamId, grantId, operation, key)
    .run();
}

describe.each(writes)("$name", ({ operation, statements, states, prepare }) => {
  it("applies all of its statements or none, and once even if the answer is lost", async () => {
    const actor = await joinNewTeam();
    const key = newKey();
    const run = await prepare(actor, key);
    await expireReceipt(actor, operation, key.idempotency_key);
    await expectAllOrNothing(run, statements);

    // Land looks for its own receipt before it says that a write failed.
    const recovered = await run(losingAnswers);
    expect(recovered).toMatchObject({ ok: true });
    const applied = await snapshot();
    expect(await run(env.DB)).toEqual(recovered);
    expect(await snapshot()).toEqual(applied);
    expect(await statesOf(actor.teamId)).toEqual(states);
    await expectConsistent(actor.teamId);
  });

  it.each(orders)("keeps its receipt during a purge, when %s goes ahead", async (ahead) => {
    const actor = await joinNewTeam();
    const key = newKey();
    const run = await prepare(actor, key);
    await expireReceipt(actor, operation, key.idempotency_key);
    const old = await queueAttempt(actor, { state: "cancelled", ended_at: 1 });
    const [result] = await race(ahead, run, purge);
    expect(result).toMatchObject({ ok: true });
    expect(await run(env.DB)).toEqual(result);
    expect(await readAttempt(actor.teamId, old)).toBeNull();
    expect(await statesOf(actor.teamId)).toEqual(states);
  });
});

it("purges all of its tables or none, and has nothing left after a lost answer", async () => {
  const actor = await joinNewTeam();
  const { publication_id: id } = await publish(actor);
  expect(await finishPublish(env.DB, actor, report(id, true))).toMatchObject({ ok: true });
  await expireReceipt(actor, "claim", crypto.randomUUID());
  await env.DB.batch([
    env.DB.prepare("update attempt set ended_at = 1 where team_id = ?").bind(actor.teamId),
    env.DB.prepare("update publication set finished_at = 1 where team_id = ?").bind(actor.teamId),
    env.DB.prepare("insert into rate_limit values (?, 1, 1)").bind(crypto.randomUUID()),
    env.DB.prepare(
      `insert into connection (connection_id, team_id, user_id, membership_id, client_id, created_at)
       values (?, 't', 'u', 'm', 'c', 1)`,
    ).bind(crypto.randomUUID()),
  ]);
  await expectAllOrNothing(purge, tables.length);
  await expect(purge(losingAnswers)).rejects.toThrow("answer lost");
  expect(Object.values(await purge(env.DB))).toEqual([0, 0, 0, 0, 0]);
  expect(await statesOf(actor.teamId)).toEqual([]);
});

it("publishes 100 claims together, or none when any of them is wrong", async () => {
  const actor = await joinNewTeam();
  const items = await holdClaims(actor, 100);
  const [first = { attempt_id: "", claim_id: "" }] = items;
  const before = await env.DB.prepare("select * from attempt where team_id = ?")
    .bind(actor.teamId)
    .all();
  for (const index of [0, 49, 50, 99]) {
    const wrong = items.with(index, { ...first, claim_id: crypto.randomUUID() });
    const result = await beginPublish(env.DB, actor, newCandidate(wrong));
    expect(result).toEqual(failure("claims_not_current"));
  }
  const repeated = await beginPublish(env.DB, actor, newCandidate(items.with(99, first)));
  expect(repeated).toEqual(failure("incompatible_batch"));
  const after = await env.DB.prepare("select * from attempt where team_id = ?")
    .bind(actor.teamId)
    .all();
  expect(after.results).toEqual(before.results);

  const input = newCandidate(items);
  expect(await beginPublish(env.DB, actor, input)).toMatchObject({
    ok: true,
    data: { attempt_ids: items.map((item) => item.attempt_id) },
  });
  await finishPublish(env.DB, actor, report(input.publication_id, true));
  expect(new Set(await statesOf(actor.teamId))).toEqual(new Set(["integrated"]));
}, 60_000);
