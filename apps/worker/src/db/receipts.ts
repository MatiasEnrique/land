import { sql } from "kysely";
import type { CompiledQuery, Expression, SqlBool } from "kysely";
import { createDb, runBatch } from "./client";

/** Seconds during which repeating a request returns its first result. */
const REPLAY_WINDOW = 24 * 60 * 60;
/** Seconds that the error of a write can take. Its receipt can expire in the meantime. */
const ERROR_DELAY = 60;

export interface WriteRequest {
  teamId: string;
  grantId: string;
  operation: string;
  idempotencyKey: string;
  /** The validated arguments, without the idempotency key. */
  input: object;
  /** Whether the connection still has access. Evaluated inside the same transaction. */
  access: Expression<SqlBool>;
}

export interface WriteExecution {
  mutations: Array<CompiledQuery>;
  /**
   * The JSON result, computed from the rows this execution wrote. A value that is not a
   * result breaks the check of the receipt and reverts the mutations.
   */
  result: Expression<unknown>;
}

export type WriteOutcome =
  | { status: "recorded"; resultJson: string }
  | { status: "key_reused" }
  | { status: "denied" };

/**
 * Apply the mutations and their receipt in one transaction, or return the receipt of the
 * first request with the same key. A revoked connection cannot read a previous receipt.
 */
export async function executeOnce(
  database: D1Database,
  request: WriteRequest,
  execution: WriteExecution,
): Promise<WriteOutcome> {
  const inputHash = await hashInput(request.input);
  const { teamId, grantId, operation, idempotencyKey, access } = request;
  const db = createDb(database);
  const removeExpired = db
    .deleteFrom("receipt")
    .where("team_id", "=", teamId)
    .where("grant_id", "=", grantId)
    .where("operation", "=", operation)
    .where("idempotency_key", "=", idempotencyKey)
    .where("expires_at", "<=", sql<number>`unixepoch()`);
  const record = sql`
    insert into receipt (
      team_id, grant_id, operation, idempotency_key, input_hash, result_json, created_at, expires_at
    )
    select ${teamId}, ${grantId}, ${operation}, ${idempotencyKey}, ${inputHash},
      ${execution.result}, unixepoch(), unixepoch() + ${REPLAY_WINDOW}
    where ${access}
    returning result_json`;

  let results: Array<D1Result>;
  try {
    results = await runBatch(database, [
      removeExpired.compile(),
      ...execution.mutations,
      record.compile(db),
    ]);
  } catch (error) {
    // A repeated key reverts every effect of this request, in the receipt or in an earlier
    // statement that found its rows already written. Reading first would delay every new write.
    const previous = await findReceipt(database, request, inputHash);
    if (previous === undefined) {
      throw error;
    }
    return previous;
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Returned by `record`.
  const [row] = (results.at(-1)?.results ?? []) as Array<{ result_json: string }>;
  return row === undefined
    ? { status: "denied" }
    : { status: "recorded", resultJson: row.result_json };
}

async function findReceipt(
  database: D1Database,
  { teamId, grantId, operation, idempotencyKey, access }: WriteRequest,
  inputHash: string,
): Promise<WriteOutcome | undefined> {
  const { rows } = await sql<{
    allowed: number;
    input_hash: string | null;
    result_json: string | null;
  }>`
    select ${access} as allowed, receipt.input_hash, receipt.result_json
    from (select 1)
    left join receipt on receipt.team_id = ${teamId}
      and receipt.grant_id = ${grantId}
      and receipt.operation = ${operation}
      and receipt.idempotency_key = ${idempotencyKey}
      and receipt.expires_at > unixepoch() - ${ERROR_DELAY}`.execute(createDb(database));
  const [row] = rows;
  if (row?.allowed !== 1) {
    return { status: "denied" };
  }
  if (row.result_json === null) {
    return undefined;
  }
  return row.input_hash === inputHash
    ? { status: "recorded", resultJson: row.result_json }
    : { status: "key_reused" };
}

async function hashInput(input: object) {
  const bytes = new TextEncoder().encode(JSON.stringify(sortKeys(input)));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Sort the keys of every object and keep the order of the arrays. */
// oxlint-disable-next-line quality/no-unknown-returns -- Only serialized to compute the hash.
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .toSorted(([left], [right]) => (left < right ? -1 : 1))
      .map(([key, entry]) => [key, sortKeys(entry)]),
  );
}
