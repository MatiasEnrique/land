import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";
import type { OxlintOverride } from "oxlint";

const workspaces = {
  regex: String.raw`^(@land/|\.\.?/(.*/)?(worker|web|specs)(/|$))`,
  message: "Keep web, worker and specs independent. Use HTTP between the web and Worker.",
};
const runtime = {
  regex: "^cloudflare:",
  message: "Pass dependencies from the Worker entry point instead of importing bindings.",
};
const mcpSdk = {
  regex: "^@modelcontextprotocol/",
  message: "Keep MCP transport and SDK types in src/mcp.ts.",
};
const authSdk = {
  regex: "^@?better-auth(/|$)",
  message: "Configure authentication in auth/better-auth.ts.",
};
const provider = {
  regex: "(^|/)better-auth([./]|$)",
  message: "Use the actor and access checks instead of the authentication provider.",
};
const identity = {
  group: ["**/auth/*", "!**/auth/access", "!**/auth/actor"],
  message: "Outside auth, only the actor and the access checks are shared.",
};
const http = {
  regex: "(^|/)http([./]|$)",
  message: "Return a result. The entry point and the MCP adapter translate it to HTTP.",
};
const storage = {
  regex: "^kysely(-d1)?(/|$)|(^|/)db([./]|$)",
  message: "Call a queue operation or an injected function instead of accessing storage.",
};
const queue = {
  regex: "(^|/)queue([./]|$)",
  message: "Queue operations depend on access checks and storage. Keep the reverse path closed.",
};
const entry = {
  regex: "(^|/)index([.][cm]?[jt]s)?$",
  message: "Import the module directly. The entry point only composes dependencies.",
};
const model = { regex: "^tla-ts(/|$)", message: "Keep the model checker in specs." };
const testCode = {
  regex: "(^|/)test/|[.](test|spec)([.]|$)|^vitest(/|$)",
  message: "Keep test fixtures and Vitest out of production code.",
};

// Overrides replace the whole rule. Include the workspace boundary in every list.
function restrict(
  files: string,
  patterns: Array<{ message: string } & ({ regex: string } | { group: Array<string> })>,
  excludeFiles: Array<string> = [],
): OxlintOverride {
  return {
    files: [files],
    excludeFiles,
    rules: { "no-restricted-imports": ["error", { patterns: [workspaces, ...patterns] }] },
  };
}

const tests = ["**/*.test.*", "**/*.spec.*"];
const worker = [model, testCode, entry, runtime];
const internal = [
  ...worker,
  mcpSdk,
  {
    regex: String.raw`^\.\.?/(.*/)?mcp([./]|$)`,
    message: "Only the entry point should load the MCP adapter.",
  },
];

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: [
    ...cloudflare.ignorePatterns,
    "**/.astro/**",
    "**/.wrangler/**",
    "**/dist/**",
    "apps/worker/worker-configuration.d.ts",
  ],
  options: { typeCheck: false },
  rules: {
    "import/no-cycle": ["error", { ignoreExternal: true }],
    "oxc/no-barrel-file": ["error", { threshold: 0 }],
  },
  overrides: [
    restrict("specs/**/*", [runtime, storage, mcpSdk, authSdk]),
    { files: ["apps/web/src/**/*.astro"], globals: { Astro: "readonly" } },
    restrict("apps/web/**/*", [
      model,
      runtime,
      storage,
      mcpSdk,
      { regex: "^better-auth$", message: "Use the browser client or the Worker API." },
    ]),
    restrict("apps/worker/**/*", [model]),
    restrict("apps/worker/src/**/*", [...internal, authSdk, provider], tests),
    restrict("apps/worker/src/index.ts", [model, testCode, mcpSdk, authSdk]),
    restrict("apps/worker/src/mcp.ts", [...worker, authSdk, provider, storage, http, identity]),
    restrict("apps/worker/src/auth/**/*", [...internal, authSdk, provider, queue], tests),
    restrict("apps/worker/src/auth/better-auth.ts", [...internal, queue]),
    restrict(
      "apps/worker/src/db/**/*",
      [
        ...internal,
        authSdk,
        provider,
        queue,
        {
          regex: "(^|/)auth(/|$)",
          message: "Storage must not depend on the authentication layer.",
        },
      ],
      tests,
    ),
    restrict(
      "apps/worker/src/webhook/**/*",
      [...internal, authSdk, provider, identity, queue],
      tests,
    ),
    restrict("apps/worker/src/queue/**/*", [...internal, authSdk, provider, http, identity], tests),
    {
      files: ["apps/worker/src/queue/**/*"],
      excludeFiles: tests,
      rules: { "no-restricted-globals": ["error", "fetch", "Request", "Response", "Headers"] },
    },
  ],
});
