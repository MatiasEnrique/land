import { defineConfig } from "astro/config";

const worker = { target: "http://127.0.0.1:8787", changeOrigin: false };

export default defineConfig({
  vite: {
    server: {
      proxy: { "/mcp": worker, "/health": worker, "/api/": worker, "/.well-known/": worker },
    },
  },
});
