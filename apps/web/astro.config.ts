import { defineConfig } from "astro/config";

const worker = { target: "http://127.0.0.1:8787", changeOrigin: false };

export default defineConfig({
  // One file per route, so /team answers directly instead of redirecting to /team/.
  build: { format: "file" },
  vite: {
    // The CSP rejects inline code. Emit every script and stylesheet as a file.
    build: { assetsInlineLimit: 0, cssCodeSplit: false },
    server: {
      proxy: { "/mcp": worker, "/health": worker, "/api/": worker, "/.well-known/": worker },
    },
  },
});
