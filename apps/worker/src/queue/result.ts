import { sql } from "kysely";
import type { Expression } from "kysely";
import { hasAccess } from "../auth/access";
import type { Actor } from "../auth/actor";
import { executeOnce } from "../db/receipts";
import type { WriteExecution } from "../db/receipts";

export const errorCodes = [
  "forbidden",
  "not_found",
  "invalid_input",
  "invalid_cursor",
  "invalid_retry",
  "invalid_state",
  "unavailable",
  "claim_lost",
  "claims_not_current",
  "incompatible_batch",
  "publication_id_reused",
  "insufficient_evidence",
  "publication_closed",
  "key_reused",
  "temporarily_unavailable",
] as const;

export type ErrorCode = (typeof errorCodes)[number];

export type Failure = { ok: false; error: { code: ErrorCode; retryable: boolean } };
export type Result<T> = { ok: true; data: T } | Failure;

export function failure(code: ErrorCode): Failure {
  return { ok: false, error: { code, retryable: code === "temporarily_unavailable" } };
}

/** The same results, built in SQL for the receipt of a write. */
export function successSql(data: Expression<unknown>) {
  return sql<string>`json_object('ok', json('true'), 'data', ${data})`;
}

export function failureSql(code: ErrorCode) {
  return sql<string>`${JSON.stringify(failure(code))}`;
}

/** Stored when the rows do not match what the execution decided. It reverts the batch. */
export const inconsistentSql = sql<string>`'inconsistent'`;

/** A UTC time in seconds as ISO 8601. */
export function timeSql(seconds: Expression<unknown>) {
  return sql<string>`strftime('%Y-%m-%dT%H:%M:%SZ', ${seconds}, 'unixepoch')`;
}

/**
 * Run a write of the queue once per idempotency key. `build` receives a new execution ID.
 * The mutations store it in the rows they change and the result reads it as evidence.
 */
export async function write<T>(
  database: D1Database,
  actor: Actor,
  operation: string,
  { idempotency_key: idempotencyKey, ...input }: { idempotency_key: string },
  build: (executionId: string) => WriteExecution,
): Promise<Result<T>> {
  const outcome = await executeOnce(
    database,
    {
      teamId: actor.teamId,
      grantId: actor.grantId,
      operation,
      idempotencyKey,
      input,
      access: hasAccess(actor),
    },
    build(crypto.randomUUID()),
  );
  if (outcome.status === "denied") {
    return failure("forbidden");
  }
  if (outcome.status === "key_reused") {
    return failure("key_reused");
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The SQL of `build` creates it.
  return JSON.parse(outcome.resultJson) as Result<T>;
}
