import { env } from "cloudflare:workers";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { beforeWrite, inOneSecond } from "../../test/queue-fixture";
import { createDb } from "./client";
import { executeOnce } from "./receipts";
import type { WriteRequest } from "./receipts";

const newRequest = (values: Partial<WriteRequest> = {}): WriteRequest => ({
  teamId: "team",
  grantId: "grant",
  operation: "submit",
  idempotencyKey: crypto.randomUUID(),
  input: { a: 1 },
  access: sql`1`,
  ...values,
});

/** Record a result that names its execution, to tell a new one from a repeated one. */
const run = (request: WriteRequest, name: string, database = env.DB) =>
  executeOnce(database, request, {
    mutations: [],
    result: sql`json_object('ok', json('true'), 'data', ${name})`,
  });

const recorded = (name: string) => ({
  status: "recorded",
  resultJson: JSON.stringify({ ok: true, data: name }),
});

function expireIn(request: WriteRequest, seconds: number) {
  return env.DB.prepare(
    "update receipt set created_at = 0, expires_at = unixepoch() + ? where idempotency_key = ?",
  )
    .bind(seconds, request.idempotencyKey)
    .run();
}

it("repeats a result for 24 hours, up to its exact last second", async () => {
  // It starts over with a new key if the clock moves to the next second.
  const { request, results } = await inOneSecond(async () => {
    const request = newRequest();
    const results = [await run(request, "first")];
    await expireIn(request, 1);
    results.push(await run(request, "ignored"));
    await expireIn(request, 0);
    results.push(await run(request, "second"));
    return { request, results };
  });
  expect(results).toEqual([recorded("first"), recorded("first"), recorded("second")]);
  // The new receipt replaced the expired one and has its own window.
  const readWindow = env.DB.prepare(
    "select expires_at - created_at from receipt where idempotency_key = ?",
  ).bind(request.idempotencyKey);
  expect(await readWindow.raw()).toEqual([[24 * 60 * 60]]);
  expect(await run(request, "ignored")).toEqual(recorded("second"));
});

it.each([{ operation: "claim" }, { grantId: "other" }, { teamId: "other" }])(
  "keeps the same key apart for %j",
  async (other) => {
    const request = newRequest();
    await run(request, "first");
    expect(await run({ ...request, ...other }, "second")).toEqual(recorded("second"));
    expect(await run(request, "ignored")).toEqual(recorded("first"));
  },
);

it("compares the input by its values, not by how it was written", async () => {
  const request = newRequest({ input: { a: 1, b: [{ c: 1, d: null }, 2] } });
  await run(request, "first");
  const same = { b: [{ d: null, c: 1 }, 2], e: undefined, a: 1 };
  expect(await run({ ...request, input: same }, "ignored")).toEqual(recorded("first"));
  for (const input of [
    { a: 1, b: [2, { c: 1, d: null }] },
    { a: "1", b: [{ c: 1, d: null }, 2] },
    { a: 1, b: [{ c: 1 }, 2] },
  ]) {
    expect(await run({ ...request, input }, "ignored")).toEqual({ status: "key_reused" });
  }
});

it("finds a repeated key even if another statement fails before its receipt", async () => {
  const request = newRequest();
  await run(request, "first");
  const failing = {
    mutations: [sql`insert into rate_limit values (null, null, null)`.compile(createDb(env.DB))],
    result: sql`json_object('ok', json('true'))`,
  };
  expect(await executeOnce(env.DB, request, failing)).toEqual(recorded("first"));
  const reused = { ...request, input: { a: 2 } };
  expect(await executeOnce(env.DB, reused, failing)).toEqual({ status: "key_reused" });
  await expect(executeOnce(env.DB, newRequest(), failing)).rejects.toThrow("NOT NULL");
});

it("finds a receipt that expired while the error of the write arrived", async () => {
  const failing = {
    mutations: [sql`insert into rate_limit values (null, null, null)`.compile(createDb(env.DB))],
    result: sql`json_object('ok', json('true'))`,
  };
  const { late, tooLate } = await inOneSecond(async () => {
    const request = newRequest();
    await run(request, "first");
    await expireIn(request, -59);
    const late = await executeOnce(env.DB, request, failing);
    await expireIn(request, -60);
    const tooLate = await executeOnce(env.DB, request, failing).catch(() => "failed");
    return { late, tooLate };
  });
  expect(late).toEqual(recorded("first"));
  expect(tooLate).toBe("failed");
});

it("does not repeat a result to a connection that lost its access meanwhile", async () => {
  const request = newRequest({
    access: sql`exists (select 1 from rate_limit where key = 'acceso')`,
  });
  await env.DB.prepare("insert into rate_limit values ('acceso', 1, 1)").run();
  expect(await run(request, "first")).toEqual(recorded("first"));
  const revoking = beforeWrite(() => Promise.resolve());
  revoking.batch = async (statements) => {
    try {
      return await env.DB.batch(statements);
    } finally {
      await env.DB.prepare("delete from rate_limit where key = 'acceso'").run();
    }
  };
  expect(await run(request, "ignored", revoking)).toEqual({ status: "denied" });
});

it("does not hide an error that is not a repeated key", async () => {
  const request = newRequest();
  const broken = executeOnce(env.DB, request, { mutations: [], result: sql`'inconsistent'` });
  await expect(broken).rejects.toThrow("CHECK constraint failed");
  expect(await run(request, "second")).toEqual(recorded("second"));
});
