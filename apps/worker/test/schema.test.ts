import { applyD1Migrations } from "cloudflare:test";
import type { D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import type { Actor } from "../src/auth/actor";
import type { AttemptTable, PublicationTable } from "../src/db/schema";
import { beginPublish } from "../src/queue/begin-publish";
import { finishPublish } from "../src/queue/finish-publish";
import { list } from "../src/queue/list";
import type { ListInput } from "../src/queue/list";
import { purgeHistory } from "../src/queue/purge";
import { failure } from "../src/queue/result";
import { status } from "../src/queue/status";
import { submit } from "../src/queue/submit";
import { holdClaim, newSha, publishAttempts, queueAttempt, readAttempt } from "./queue-fixture";
import { createTeam, joinTeam } from "./team-fixture";

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- vitest.config.ts adds it.
const migrations = (env as Env & { TEST_MIGRATIONS: Array<D1Migration> }).TEST_MIGRATIONS;

const claimed = {
  state: "claimed",
  claim_id: "claim",
  claimed_by_grant_id: "grant",
  expires_at: 1,
  policy: "squash",
} as const;

async function insertPublication(teamId: string, values: Partial<PublicationTable> = {}) {
  const row: Partial<PublicationTable> = {
    team_id: teamId,
    publication_id: crypto.randomUUID(),
    repo: "github.com/equipo/proyecto",
    target_ref: "refs/heads/main",
    base_sha: newSha(),
    candidate_sha: newSha(),
    policy: "squash",
    started_by_grant_id: "grant",
    execution_id: "execution",
    items_json: '[{"attempt_id":"a","claim_id":"c"}]',
    started_at: 1,
    outcome: "pending",
    ...values,
  };
  const columns = Object.keys(row);
  await env.DB.prepare(
    `insert into publication (${columns.join(", ")}) values (${columns.map(() => "?").join(", ")})`,
  )
    .bind(...Object.values(row))
    .run();
}

/** Leave the database as before the first migration. */
async function dropTables() {
  // The newest first, because a table cannot be dropped after the ones it references.
  const { results } = await env.DB.prepare(
    `select name from sqlite_schema
     where type = 'table' and substr(name, 1, 3) <> '_cf' and substr(name, 1, 6) <> 'sqlite'
     order by rowid desc`,
  ).all<{ name: string }>();
  await env.DB.batch(results.map(({ name }) => env.DB.prepare(`drop table "${name}"`)));
}

it("applies the queue migration over a database that only has identities", async () => {
  await dropTables();
  await applyD1Migrations(env.DB, migrations.slice(0, 1));
  const author = await joinTeam(await createTeam());
  await expect(queueAttempt(author)).rejects.toThrow("no such table: attempt");
  await applyD1Migrations(env.DB, migrations);
  await applyD1Migrations(env.DB, migrations);
  const attemptId = await queueAttempt(author);
  expect((await readAttempt(author.teamId, attemptId))?.state).toBe("queued");
  expect((await env.DB.prepare("pragma foreign_key_check").all()).results).toEqual([]);
});

/** Every attempt and every index of its table. */
async function readAttempts() {
  const [rows, indexes] = await env.DB.batch<Partial<AttemptTable> & { name?: string }>([
    env.DB.prepare("select * from attempt order by team_id, attempt_id"),
    env.DB.prepare(
      `select name, sql from sqlite_schema
       where type = 'index' and tbl_name = 'attempt' order by name`,
    ),
  ]);
  return { rows: rows?.results, indexes: indexes?.results };
}

it("keeps the history and the work in progress when it adds a reason", async () => {
  await dropTables();
  await applyD1Migrations(env.DB, migrations.slice(0, 2));
  const author = await joinTeam(await createTeam());
  const implementation = { implementation_id: crypto.randomUUID() };
  const conflict = { state: "conflict", reason: "merge_conflict", ended_at: 1 } as const;
  const first = await queueAttempt(author, { ...implementation, ...conflict });
  const second = await queueAttempt(author, {
    ...implementation,
    ...conflict,
    retry_of: first,
    attempt_number: 2,
  });
  const current = await queueAttempt(author, {
    ...implementation,
    ...claimed,
    retry_of: second,
    attempt_number: 3,
  });
  await publishAttempts(author, [await queueAttempt(author)], false);
  await publishAttempts(author, [await queueAttempt(author)], true);
  await queueAttempt(author, { state: "cancelled", ended_at: 1 });
  await queueAttempt(await joinTeam(await createTeam()), { attempt_id: first });
  await expect(queueAttempt(author, { ...conflict, reason: "checks_failed" })).rejects.toThrow(
    "CHECK constraint failed",
  );

  const before = await readAttempts();
  expect(before.rows).toHaveLength(7);
  await applyD1Migrations(env.DB, migrations.slice(0, 3));
  expect(await readAttempts()).toEqual(before);

  expect((await env.DB.prepare("pragma foreign_key_check").all()).results).toEqual([]);
  const { results: references } = await env.DB.prepare(
    "select distinct \"table\" as name from pragma_foreign_key_list('attempt') order by name",
  ).all();
  expect(references).toEqual([{ name: "attempt" }, { name: "publication" }]);
  await expect(
    env.DB.prepare("delete from attempt where attempt_id = ? and team_id = ?")
      .bind(second, author.teamId)
      .run(),
  ).rejects.toThrow("FOREIGN KEY constraint failed");
  expect(await readAttempt(author.teamId, current)).toMatchObject({ retry_of: second });
  await queueAttempt(author, { ...conflict, reason: "checks_failed" });
});

it("puts what was already there in the merge queue when it adds the review queue", async () => {
  await dropTables();
  await applyD1Migrations(env.DB, migrations.slice(0, 4));
  const author = await joinTeam(await createTeam());
  const conflict = { state: "conflict", reason: "checks_failed", ended_at: 1 } as const;
  const first = await queueAttempt(author, conflict);
  await queueAttempt(author, { ...claimed, retry_of: first, attempt_number: 2 });
  await publishAttempts(author, [await queueAttempt(author)], false);
  await publishAttempts(author, [await queueAttempt(author)], true);
  const url = "https://hooks.example.com/secreto";
  const receipt = `insert into receipt values (?, 'grant', ?, ?, 'hash', ?, 1, 2)`;
  const submitted = { ok: true, data: { attempt_id: first, state: "queued", created: true } };
  const released = { ok: true, data: { attempt_id: first, state: "queued" } };
  const rejected = failure("invalid_retry");
  await env.DB.batch([
    env.DB.prepare("insert into webhook values (?, ?)").bind(author.teamId, url),
    ...[
      ["submit", "a", submitted],
      ["submit", "b", rejected],
      ["release", "a", released],
    ].map(([operation, key, result]) =>
      env.DB.prepare(receipt).bind(author.teamId, operation, key, JSON.stringify(result)),
    ),
  ]);

  const before = await readAttempts();
  await applyD1Migrations(env.DB, migrations);
  const after = await readAttempts();
  expect(after.rows).toEqual(before.rows?.map((row) => ({ ...row, queue: "merge" })));
  expect(after.indexes?.map((index) => index.name)).toEqual(
    before.indexes?.map((index) => index.name),
  );
  expect((await env.DB.prepare("pragma foreign_key_check").all()).results).toEqual([]);
  expect((await env.DB.prepare("select * from webhook").all()).results).toEqual([
    { team_id: author.teamId, queue: "merge", url },
  ]);
  const receipts = await env.DB.prepare(
    "select result_json from receipt order by operation desc, idempotency_key",
  ).all<{ result_json: string }>();
  expect(`[${receipts.results.map((row) => row.result_json).join()}]`).toBe(
    JSON.stringify([{ ok: true, data: { ...submitted.data, queue: "merge" } }, rejected, released]),
  );
  await queueAttempt(author, { ...conflict, queue: "review", reason: "changes_requested" });
});

it.each<[string, Partial<AttemptTable>]>([
  ["a claim without its data", { state: "claimed" }],
  ["a claim without expiry", { ...claimed, expires_at: null }],
  ["a claim without policy", { ...claimed, policy: null }],
  ["a claim without holder", { ...claimed, claimed_by_grant_id: null }],
  ["a queued attempt with a claim", { ...claimed, state: "queued" }],
  ["a conflict without reason", { state: "conflict", ended_at: 1 }],
  ["a queued attempt with a reason", { reason: "merge_conflict" }],
  ["a closed attempt without an end", { state: "cancelled" }],
  ["a queued attempt with an end", { ended_at: 1 }],
  ["publishing without a publication", { state: "publishing" }],
  ["integrated without a publication", { state: "integrated", ended_at: 1 }],
  ["a first attempt with number 0", { attempt_number: 0 }],
  ["a second attempt without a previous one", { attempt_number: 2 }],
])("rejects %s", async (_, values) => {
  const author = await joinTeam(await createTeam());
  await expect(queueAttempt(author, values)).rejects.toThrow("CHECK constraint failed");
});

it.each(["state = 'lost'", "queue = 'lost'", "state = 'conflict', reason = 'lost', ended_at = 1"])(
  "rejects the unknown value in %s",
  async (change) => {
    const attemptId = await queueAttempt(await joinTeam(await createTeam()));
    const update = env.DB.prepare(`update attempt set ${change} where attempt_id = ?`);
    await expect(update.bind(attemptId).run()).rejects.toThrow("CHECK constraint failed");
  },
);

it("rejects publishing a change that is still in review", async () => {
  const author = await joinTeam(await createTeam());
  const attemptId = await queueAttempt(author, { queue: "review" });
  for (const accepted of [false, true]) {
    await expect(publishAttempts(author, [attemptId], accepted)).rejects.toThrow(
      "CHECK constraint failed",
    );
  }
});

it("rejects a first attempt that has a previous one", async () => {
  const author = await joinTeam(await createTeam());
  const previous = await queueAttempt(author);
  await expect(queueAttempt(author, { retry_of: previous })).rejects.toThrow(
    "CHECK constraint failed",
  );
});

const finished = { finished_at: 2, finished_by_grant_id: "grant" };

it.each<[string, Partial<PublicationTable>]>([
  ["a candidate equal to its base", { base_sha: "a", candidate_sha: "a" }],
  ["SHAs of two lengths", { base_sha: "a", candidate_sha: "bb" }],
  ["an empty candidate", { items_json: "[]" }],
  ["a candidate of 101", { items_json: JSON.stringify(Array.from({ length: 101 }, () => ({}))) }],
  ["items that are not a list", { items_json: "{}" }],
  ["a pending result with evidence", { evidence: "ancestor" }],
  ["a pending result with an end", finished],
  ["an accepted result without evidence", { outcome: "accepted", ...finished }],
  ["an accepted result without an end", { outcome: "accepted", evidence: "ancestor" }],
  [
    "an accepted result with evidence of a rejection",
    { outcome: "accepted", evidence: "push_rejected", ...finished },
  ],
  [
    "a rejected result with evidence of a push",
    { outcome: "rejected", evidence: "push_accepted", ...finished },
  ],
])("rejects %s", async (_, values) => {
  await expect(insertPublication(await createTeam(), values)).rejects.toThrow(
    "CHECK constraint failed",
  );
});

it("rejects relations with rows of another team", async () => {
  const author = await joinTeam(await createTeam());
  const stranger = await joinTeam(await createTeam());
  const foreign = await queueAttempt(stranger);
  const publicationId = await publishAttempts(stranger, [foreign], false);
  await expect(queueAttempt(author, { retry_of: foreign, attempt_number: 2 })).rejects.toThrow(
    "FOREIGN KEY constraint failed",
  );
  await expect(
    queueAttempt(author, { state: "publishing", publication_id: publicationId }),
  ).rejects.toThrow("FOREIGN KEY constraint failed");
});

it("keeps two teams apart when they use the same IDs", async () => {
  const author = await joinTeam(await createTeam());
  const stranger = await joinTeam(await createTeam());
  const values = { attempt_id: "a", implementation_id: "i", source_sha: newSha() };
  await queueAttempt(author, values);
  await queueAttempt(stranger, values);
  await expect(queueAttempt(author, { attempt_id: "a" })).rejects.toThrow(
    "UNIQUE constraint failed",
  );
  const page = await status(env.DB, author, { implementation_id: "i" }, "secret");
  expect(page.ok && page.data.items.map((attempt) => attempt.author_id)).toEqual([author.userId]);
});

it("allows one successor per conflict and one active attempt per implementation", async () => {
  const author = await joinTeam(await createTeam());
  const implementation = { implementation_id: crypto.randomUUID() };
  const conflict = { state: "conflict", reason: "merge_conflict", ended_at: 1 } as const;
  const first = await queueAttempt(author, { ...implementation, ...conflict });
  const successor = { ...implementation, retry_of: first, attempt_number: 2 };
  await queueAttempt(author, successor);
  const unique = "UNIQUE constraint failed: attempt.team_id, attempt.";
  await expect(
    queueAttempt(author, { ...successor, ...conflict, attempt_number: 3 }),
  ).rejects.toThrow(`${unique}retry_of`);
  await expect(
    queueAttempt(author, { ...successor, ...conflict, retry_of: await queueAttempt(author) }),
  ).rejects.toThrow(`${unique}implementation_id, attempt.attempt_number`);
  await expect(
    queueAttempt(author, {
      ...successor,
      retry_of: await queueAttempt(author),
      attempt_number: 3,
    }),
  ).rejects.toThrow(`${unique}implementation_id`);
});

it("holds a version per target while it is active or integrated", async () => {
  const author = await joinTeam(await createTeam());
  const version = { source_sha: newSha() };
  const isTaken = async () => {
    await expect(queueAttempt(author, version)).rejects.toThrow(
      "UNIQUE constraint failed: attempt.team_id, attempt.repo, attempt.target_ref, attempt.source_sha",
    );
  };
  await queueAttempt(author, { ...version, state: "cancelled", ended_at: 1 });
  await queueAttempt(author, {
    ...version,
    state: "conflict",
    reason: "missing_commit",
    ended_at: 1,
  });
  const attemptId = await queueAttempt(author, { ...version, ...claimed });
  await isTaken();
  await env.DB.prepare(
    `update attempt set state = 'queued', claim_id = null, claimed_by_grant_id = null,
       expires_at = null, policy = null
     where attempt_id = ?`,
  )
    .bind(attemptId)
    .run();
  await isTaken();
  await publishAttempts(author, [attemptId], false);
  await isTaken();
  await publishAttempts(author, [attemptId], true);
  await isTaken();
  await queueAttempt(author, { ...version, target_ref: "refs/heads/estable" });
  await queueAttempt(author, { ...version, repo: "github.com/equipo/otro" });
});

it.each(["inconsistent", "{}", '{"ok":1}', "null"])(
  "rejects the receipt of an execution that returned %s",
  async (result) => {
    const insert = env.DB.prepare(
      `insert into receipt values ('team', 'grant', 'submit', ?, 'hash', ?, 1, 2)`,
    ).bind(crypto.randomUUID(), result);
    await expect(insert.run()).rejects.toThrow("CHECK constraint failed");
  },
);

it("rejects a publication with an unknown policy and a receipt that is born expired", async () => {
  const teamId = await createTeam();
  const publicationId = crypto.randomUUID();
  await insertPublication(teamId, { publication_id: publicationId });
  for (const statement of [
    env.DB.prepare("update publication set policy = 'rebase' where publication_id = ?"),
    env.DB.prepare(
      `insert into receipt values ('team', 'grant', 'submit', ?, 'hash', '{"ok":true}', 2, 2)`,
    ),
  ]) {
    await expect(statement.bind(publicationId).run()).rejects.toThrow("CHECK constraint failed");
  }
});

/** Two teams with a long history and a short queue in several repositories and targets. */
async function fillQueue(teams: Array<Actor>) {
  for (const { teamId, userId } of teams) {
    await env.DB.prepare(
      `with recursive counter(n) as (select 1 union all select n + 1 from counter where n < 3000)
       insert into attempt (
         team_id, attempt_id, implementation_id, attempt_number, author_id, repo, source_ref,
         source_sha, target_ref, first_queued_at, queued_at, state, reason, ended_at, execution_id
       )
       select ?, 'a' || n, 'i' || n, 1, ?, 'github.com/equipo/r' || (n % 5), 'refs/heads/cambio',
         'sha' || n, iif(n % 3 = 0, 'refs/heads/estable', 'refs/heads/main'), n, n,
         case when n > 2900 then 'queued' when n % 2 = 0 then 'cancelled' else 'conflict' end,
         iif(n <= 2900 and n % 2 = 1, 'merge_conflict', null), iif(n <= 2900, n, null), 'test'
       from counter`,
    )
      .bind(teamId, userId)
      .run();
  }
}

/** Run an operation and return the plan of each of its statements over `attempt`. */
async function explain(operation: (database: D1Database) => Promise<object>) {
  const queries: Array<{ query: string; values: Array<unknown> }> = [];
  const prepare = (query: string) => ({
    bind: (...values: Array<unknown>) => {
      if (/\battempt\b/.test(query)) {
        queries.push({ query, values });
      }
      return env.DB.prepare(query).bind(...values);
    },
  });
  const database = new Proxy(env.DB, {
    get: (target, name) => (name === "prepare" ? prepare : target.batch.bind(target)),
  });
  expect(await operation(database)).not.toMatchObject({ ok: false });
  const steps: Array<string> = [];
  for (const { query, values } of queries) {
    const plan = await env.DB.prepare(`explain query plan ${query}`)
      .bind(...values)
      .all<{ detail: string }>();
    steps.push(...plan.results.map((step) => step.detail));
  }
  return steps;
}

it("reads the queue through indexes, in order and from the position of the cursor", async () => {
  const author = await joinTeam(await createTeam());
  await fillQueue([author, await joinTeam(await createTeam())]);
  const target = { repo: "github.com/equipo/r1", target_ref: "refs/heads/main" };
  const byAge = "<expr>=? AND (first_queued_at,attempt_id)>(?,?)";
  const cases: Array<[ListInput, string]> = [
    [{}, "attempt_team_order_idx (team_id=? AND queue=?"],
    [target, "attempt_target_order_idx (team_id=? AND queue=? AND repo=? AND target_ref=?"],
    [{ state: "conflict" }, "attempt_team_state_idx (team_id=? AND queue=? AND state=?"],
    [{ state: "conflict", ...target }, "attempt_team_state_idx (team_id=? AND queue=? AND state=?"],
  ];
  for (const [input, index] of cases) {
    const first = await list(env.DB, author, { ...input, limit: 2 }, "secret");
    const cursor = first.ok ? first.data.next_cursor : null;
    if (cursor === null) {
      throw new Error("Expected another page");
    }
    for (const [page, seek] of [
      [input, `${index})`],
      [{ ...input, cursor }, `${index} AND ${byAge})`],
    ] as const) {
      const steps = await explain((database) => list(database, author, page, "secret"));
      expect(steps).toContain(`SEARCH attempt USING INDEX ${seek}`);
      expect(steps.filter((step) => /SCAN attempt|TEMP B-TREE FOR ORDER BY/.test(step))).toEqual(
        [],
      );
    }
  }

  const history = await explain((database) =>
    status(database, author, { implementation_id: "i7" }, "secret"),
  );
  expect(history).toContain(
    "SEARCH attempt USING INDEX attempt_implementation_number_uidx (team_id=? AND implementation_id=?)",
  );
  expect(history.filter((step) => /SCAN attempt|TEMP B-TREE FOR ORDER BY/.test(step))).toEqual([]);
});

it("finds duplicates and successors through indexes", async () => {
  const author = await joinTeam(await createTeam());
  await fillQueue([author, await joinTeam(await createTeam())]);
  const version = { repo: "github.com/equipo/r1", target_ref: "refs/heads/main" };
  for (const retry of [{}, { retry_of: "a1" }]) {
    const steps = await explain((database) =>
      submit(database, author, {
        idempotency_key: crypto.randomUUID(),
        source_ref: "refs/heads/cambio",
        source_sha: newSha(),
        ...version,
        ...retry,
      }),
    );
    expect(steps).toContain(
      "SEARCH attempt USING INDEX attempt_version_uidx (team_id=? AND repo=? AND target_ref=? AND source_sha=?)",
    );
    expect(steps.filter((step) => /SCAN (attempt|previous)/.test(step))).toEqual([]);
  }
});

it("finds each attempt of a publication by its key, whatever the history of the team", async () => {
  const integrator = await joinTeam(await createTeam());
  await fillQueue([integrator]);
  const publicationId = crypto.randomUUID();
  const items = [await holdClaim(integrator), await holdClaim(integrator)];
  const key = { idempotency_key: crypto.randomUUID(), publication_id: publicationId };
  for (const operation of [
    (database: D1Database) =>
      beginPublish(database, integrator, {
        ...key,
        base_sha: newSha(),
        candidate_sha: newSha(),
        items,
      }),
    (database: D1Database) =>
      finishPublish(database, integrator, {
        ...key,
        outcome: "rejected",
        evidence: "push_rejected",
      }),
    (database: D1Database) => purgeHistory(database, 1),
  ]) {
    const steps = await explain(operation);
    expect(steps).toContainEqual(
      expect.stringMatching(/^SEARCH attempt .*\(team_id=\? AND attempt_id=\?\)$/),
    );
    const slow = /^SCAN (attempt|publication)|^SEARCH attempt .*\(team_id=\?\)$/;
    expect(steps.filter((step) => slow.test(step))).toEqual([]);
  }
});
