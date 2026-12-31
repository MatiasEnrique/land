import { applyD1Migrations } from "cloudflare:test";
import type { D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Each test file has its own D1. Use the same migrations as an installation.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- vitest.config.ts adds it.
const { DB, TEST_MIGRATIONS } = env as Env & { TEST_MIGRATIONS: Array<D1Migration> };
await applyD1Migrations(DB, TEST_MIGRATIONS);
