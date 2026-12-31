import { checkDatabase } from "./db/client";
import { createMcp } from "./mcp";

export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      const origin = request.headers.get("Origin");
      if (origin !== null && origin !== url.origin) {
        return new Response("Forbidden", { status: 403 });
      }
      const mcp = createMcp(() => checkDatabase(env.DB));
      return mcp.fetch(request);
    }
    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({ status: "ok" });
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
