import { Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";

export async function checkDatabase(database: D1Database) {
  const db = new Kysely({ dialect: new D1Dialect({ database }) });
  await db.selectNoFrom((expression) => expression.lit(1).as("ok")).executeTakeFirstOrThrow();
}
