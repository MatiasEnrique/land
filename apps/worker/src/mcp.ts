import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";

export function createMcp(checkDatabase: () => Promise<void>) {
  return createMcpHandler(() => {
    const server = new McpServer({ name: "land", version: "0.1.0" });
    server.registerTool(
      "land_status",
      {
        description: "Check whether Land can reach its database.",
        annotations: { readOnlyHint: true },
      },
      async () => {
        try {
          await checkDatabase();
        } catch {
          // The MCP SDK forwards uncaught exception messages to the caller.
          return { isError: true, content: [{ type: "text", text: "Database unavailable" }] };
        }
        return { content: [{ type: "text", text: "ok" }] };
      },
    );
    return server;
  });
}
