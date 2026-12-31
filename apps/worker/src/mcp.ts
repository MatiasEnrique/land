import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { createDatabase } from "./db";

export const mcp = createMcpHandler(() => {
  const server = new McpServer({ name: "land", version: "0.1.0" });
  server.registerTool(
    "land_status",
    {
      description: "Check whether Land can reach its database.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const db = createDatabase(env.DB);
      await db.selectNoFrom((expression) => expression.lit(1).as("ok")).executeTakeFirstOrThrow();
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
  return server;
});
