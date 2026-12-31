import { Kysely } from "kysely";
import type { CompiledQuery } from "kysely";
import { D1Dialect } from "kysely-d1";
import type { Database } from "./schema";

export function createDb(database: D1Database) {
  return new Kysely<Database>({ dialect: new D1Dialect({ database }) });
}

/** Run the statements in order in one transaction. Any SQL error reverts all of them. */
export async function runBatch(database: D1Database, queries: Array<CompiledQuery>) {
  return database.batch(
    queries.map((query) => database.prepare(query.sql).bind(...query.parameters)),
  );
}

export async function checkDatabase(database: D1Database) {
  await createDb(database)
    .selectNoFrom((expression) => expression.lit(1).as("ok"))
    .executeTakeFirstOrThrow();
}
