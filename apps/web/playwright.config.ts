import { existsSync } from "node:fs";
import { chromium, defineConfig } from "@playwright/test";
import { databaseFolder, origin, port, workerLog } from "./test/environment";

const wrangler = "pnpm exec wrangler";

export default defineConfig({
  testDir: "test",
  testMatch: "*.test.ts",
  fullyParallel: true,
  forbidOnly: process.env["CI"] !== undefined,
  // Generous, because the Worker and the browsers share the processor with other work.
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: origin,
    locale: "es-AR",
    permissions: ["clipboard-read", "clipboard-write"],
    screenshot: "only-on-failure",
    launchOptions: chromiumOptions(),
  },
  projects: [
    { name: "1280px", use: { viewport: { width: 1280, height: 860 } } },
    { name: "360px", use: { viewport: { width: 360, height: 740 } } },
  ],
  webServer: {
    cwd: "../worker",
    // The example file replaces the .dev.vars of the developer, so a test never sends real mail.
    command: [
      `${wrangler} d1 migrations apply DB --local --persist-to "${databaseFolder}"`,
      `${wrangler} dev --local --port ${port} --persist-to "${databaseFolder}" --env-file .dev.vars.example --var LAND_ORIGIN:${origin} > "${workerLog}"`,
    ].join(" && "),
    env: { WRANGLER_HIDE_BANNER: "true", WRANGLER_SEND_METRICS: "false" },
    url: `${origin}/health`,
  },
});

/** CHROMIUM_PATH, the Chromium that Playwright installs or the one of the system, in that order. */
function chromiumOptions() {
  const system = ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];
  const executablePath =
    process.env["CHROMIUM_PATH"] ??
    (existsSync(chromium.executablePath()) ? undefined : system.find((path) => existsSync(path)));
  return executablePath === undefined ? {} : { executablePath };
}
