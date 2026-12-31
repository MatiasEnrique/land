import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { createTeam, joinTeam, removeMember } from "../../test/team-fixture";
import { queueAttempt } from "../../test/queue-fixture";
import type { Actor } from "../auth/actor";
import { list } from "./list";
import { failure } from "./result";
import { status } from "./status";
import type { StatusInput } from "./status";

const secret = "a secret only the Worker knows";
const read = (actor: Actor, input: StatusInput) => status(env.DB, actor, input, secret);

/** An implementation corrected several times, all in the same second. */
async function queueHistory(author: Actor, length: number) {
  const implementationId = crypto.randomUUID();
  const attemptIds: Array<string> = [];
  for (let number = 1; number <= length; number++) {
    attemptIds.push(
      await queueAttempt(author, {
        implementation_id: implementationId,
        attempt_number: number,
        retry_of: attemptIds.at(-1) ?? null,
        first_queued_at: 1_790_000_000,
        queued_at: 1_790_000_000,
        ...(number < length && {
          state: "conflict",
          reason: "merge_conflict",
          ended_at: 1_790_000_000,
        }),
      }),
    );
  }
  return { implementationId, newestFirst: attemptIds.toReversed() };
}

it("returns the history with the successor first, even in the same second", async () => {
  const author = await joinTeam(await createTeam());
  const { implementationId, newestFirst } = await queueHistory(author, 2);
  await queueAttempt(author);
  const page = await read(author, { implementation_id: implementationId });
  expect(page).toMatchObject({
    ok: true,
    data: {
      items: [
        { attempt_id: newestFirst[0], retry_of: newestFirst[1], state: "queued", reason: null },
        { attempt_id: newestFirst[1], retry_of: null, state: "conflict", reason: "merge_conflict" },
      ],
      next_cursor: null,
    },
  });
});

it("walks every page without gaps or duplicates", async () => {
  const author = await joinTeam(await createTeam());
  const { implementationId, newestFirst } = await queueHistory(author, 11);
  for (const limit of [1, 2, 10, 11]) {
    const seen: Array<string> = [];
    let cursor: string | null | undefined;
    while (cursor !== null) {
      const page = await read(author, { implementation_id: implementationId, limit, cursor });
      if (!page.ok) {
        throw new Error(page.error.code);
      }
      expect(page.data.items.length).toBeLessThanOrEqual(limit);
      seen.push(...page.data.items.map((attempt) => attempt.attempt_id));
      cursor = page.data.next_cursor;
    }
    expect(seen).toEqual(newestFirst);
  }
});

it("reports an unknown implementation like one of another team", async () => {
  const author = await joinTeam(await createTeam());
  const stranger = await joinTeam(await createTeam());
  const { implementationId } = await queueHistory(author, 2);
  expect(await read(stranger, { implementation_id: implementationId })).toEqual(
    failure("not_found"),
  );
  expect(await read(author, { implementation_id: crypto.randomUUID() })).toEqual(
    failure("not_found"),
  );
});

it("rejects a cursor from another implementation, team or operation", async () => {
  const author = await joinTeam(await createTeam());
  const stranger = await joinTeam(await createTeam());
  const { implementationId } = await queueHistory(author, 2);
  const other = await queueHistory(author, 2);
  const page = await read(author, { implementation_id: implementationId, limit: 1 });
  const cursor = page.ok ? page.data.next_cursor : null;
  if (cursor === null) {
    throw new Error("Expected another page");
  }
  const rejected = failure("invalid_cursor");
  expect(await read(author, { implementation_id: other.implementationId, cursor })).toEqual(
    rejected,
  );
  expect(await read(stranger, { implementation_id: implementationId, cursor })).toEqual(rejected);
  expect(await list(env.DB, author, { cursor }, secret)).toEqual(rejected);
});

it.each([0, 101, 2.5])("rejects the limit %d", async (limit) => {
  const author = await joinTeam(await createTeam());
  const { implementationId } = await queueHistory(author, 1);
  expect(await read(author, { implementation_id: implementationId, limit })).toEqual(
    failure("invalid_input"),
  );
});

it("denies a removed member before revealing if the implementation exists", async () => {
  const author = await joinTeam(await createTeam());
  const { implementationId } = await queueHistory(author, 1);
  await removeMember(author);
  expect(await read(author, { implementation_id: implementationId })).toEqual(failure("forbidden"));
  expect(await read(author, { implementation_id: crypto.randomUUID() })).toEqual(
    failure("forbidden"),
  );
});
