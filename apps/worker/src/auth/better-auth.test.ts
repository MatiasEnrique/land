import { getAuthTables } from "better-auth/db";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { createProvider } from "./better-auth";

const snakeCase = (name: string) => name.replaceAll(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();

const provider = createProvider({
  database: env.DB,
  origin: "http://localhost:4321",
  secret: "x".repeat(32),
  sendMail: () => Promise.resolve(),
});

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

// An upgrade of the provider that changes its schema needs a migration.
it.each(Object.values(getAuthTables(provider.options)))(
  "has in D1 the columns that the provider expects in $modelName",
  async ({ modelName, fields }) => {
    const { results } = await env.DB.prepare("select name, [notnull] from pragma_table_info(?)")
      .bind(snakeCase(modelName))
      .all<{ name: string; notnull: number }>();
    const expected = Object.entries(fields).map(([name, { fieldName, required }]) => ({
      name: snakeCase(fieldName ?? name),
      notnull: required === false ? 0 : 1,
    }));
    expect(results.toSorted(byName)).toEqual(
      [{ name: "id", notnull: 1 }, ...expected].toSorted(byName),
    );
  },
);

it("reports a failure of the provider without printing it", async () => {
  const onError = vi.fn();
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const { $context: context } = createProvider({
    database: env.DB,
    origin: "http://localhost:4321",
    secret: "x".repeat(32),
    sendMail: () => Promise.resolve(),
    onError,
  });
  (await context).logger.error("secreto-interno", new Error("secreto-interno"));
  expect(onError).toHaveBeenCalledExactlyOnceWith();
  expect(error).not.toHaveBeenCalled();
});
