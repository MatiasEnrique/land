import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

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
});
