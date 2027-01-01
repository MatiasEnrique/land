import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const oxlint = fileURLToPath(new URL("bin/oxlint", import.meta.resolve("oxlint/package.json")));
const config = new URL("./oxlint.config.ts", import.meta.url).href;

function lint(files: Record<string, string>) {
  const cwd = mkdtempSync(join(tmpdir(), "land-imports-"));
  try {
    // Run the real overrides against a miniature workspace, without a TypeScript project.
    writeFileSync(
      join(cwd, "oxlint.config.ts"),
      `import base from ${JSON.stringify(config)};
       export default { ...base, options: { typeAware: false, typeCheck: false } };`,
    );
    for (const [name, source] of Object.entries(files)) {
      const path = join(cwd, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, source);
    }
    return spawnSync(
      process.execPath,
      [oxlint, "--threads=1", "--format=json", ...Object.keys(files)],
      {
        cwd,
        encoding: "utf8",
      },
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

it("allows the composition root, access predicates and local D1 tests", () => {
  const result = lint({
    "apps/worker/src/index.ts":
      'import "./mcp"; import "./db/client"; import "./auth/better-auth";',
    "apps/worker/src/mcp.ts": 'import "@modelcontextprotocol/server"; import "./queue/claim";',
    "apps/worker/src/auth/better-auth.ts": 'import "better-auth"; import "@better-auth/mcp";',
    "apps/worker/src/queue/claim.ts":
      'import "../auth/access"; import "../auth/actor"; import "../db/client"; import "kysely";',
    "apps/worker/src/queue/claim.test.ts":
      'import "cloudflare:workers"; import "vitest"; import "./claim";',
    "apps/worker/src/webhook/settings.ts":
      'import "../auth/access"; import "../db/client"; import "../http"; import "kysely";',
    "apps/web/src/pages/team.astro": '---\nimport "better-auth/client";\n---\n<main />',
    "apps/web/src/layouts/BaseLayout.astro":
      "---\nconst { title } = Astro.props;\n---\n<title>{title}</title>",
    "specs/queue.test.ts": 'import "tla-ts";',
  });
  expect(result.status, result.stderr + result.stdout).toBe(0);
});

it("keeps each workspace and the Worker modules isolated, even under overlapping overrides", () => {
  const files = {
    "apps/worker/src/index.ts": 'import "@modelcontextprotocol/server";',
    "apps/worker/src/mcp.ts":
      'import "./db/client"; import "./http"; import "cloudflare:workers"; import "kysely";',
    "apps/worker/src/auth/actor.ts": 'import "../queue/claim"; import "@better-auth/mcp";',
    "apps/worker/src/auth/better-auth.ts": 'import "../mcp"; import "../queue/claim";',
    "apps/worker/src/db/client.ts": 'export { claim } from "../queue/claim";',
    "apps/worker/src/db/schema.ts": 'import type { Actor } from "../auth/actor";',
    "apps/worker/src/queue/claim.ts": 'import "../mcp"; import "../auth/better-auth";',
    "apps/worker/src/queue/release.ts": 'import "../http"; import "../auth/connection";',
    "apps/worker/src/queue/renew.ts": 'import "cloudflare:workers"; import "./claim.test";',
    "apps/worker/src/queue/nested/probe.ts":
      'export const load = () => import("@modelcontextprotocol/server");',
    "apps/worker/src/queue/claim.test.ts": 'import "@land/specs";',
    "apps/worker/src/webhook/settings.ts": 'import "../queue/claim"; import "../auth/connection";',
    "apps/worker/src/webhook/call.ts": 'import "../mcp"; import "cloudflare:workers";',
    "apps/web/src/pages/team.astro": '---\nimport "../../../worker/src/db/client";\n---\n<main />',
    "specs/queue.test.ts": 'import "../apps/worker/src/queue/claim";',
  };
  const result = lint(files);
  expect(result.status, result.stderr + result.stdout).toBe(1);
  const report: unknown = JSON.parse(result.stdout);
  for (const [file, source] of Object.entries(files)) {
    for (const [, specifier] of source.matchAll(/"([^"]+)"/g)) {
      expect(report).toMatchObject({
        diagnostics: expect.arrayContaining([
          expect.objectContaining({
            filename: normalize(file),
            code: "eslint(no-restricted-imports)",
            message: expect.stringContaining(`'${specifier}'`),
          }),
        ]),
      });
    }
  }
});

it("rejects cycles, wildcard barrels and HTTP in a queue operation", () => {
  const result = lint({
    "apps/worker/src/queue/one.ts": 'import "./two"; export const run = () => fetch("/");',
    "apps/worker/src/queue/two.ts": 'import "./one";',
    "apps/worker/src/queue/barrel.ts": 'export * from "./one";',
  });
  expect(result.status, result.stderr + result.stdout).toBe(1);
  for (const rule of ["import(no-cycle)", "oxc(no-barrel-file)", "eslint(no-restricted-globals)"]) {
    expect(result.stdout).toContain(rule);
  }
});
