import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { runGit } from "./test/git-service";

const migrations = await readD1Migrations("./migrations");

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: migrations,
          BETTER_AUTH_SECRET: "test-secret-0123456789-0123456789-0123456789",
          // Hide the values of .dev.vars: a test must never send real mail.
          RESEND_API_KEY: "",
          MAIL_FROM: "",
        },
        serviceBindings: {
          GIT: async (request) => Response.json(await runGit(await request.json())),
        },
      },
    }),
  ],
  test: {
    maxWorkers: "50%",
    setupFiles: ["./test/apply-migrations.ts"],
    silent: "passed-only",
  },
});
