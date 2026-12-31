import { expect, it } from "vitest";
import { connectMcp } from "../test/mcp-client";
import { createMcp } from "./mcp";

it("keeps internal database errors out of public MCP responses", async () => {
  const mcp = createMcp(async () => {
    throw new Error("D1_ERROR: internal query details");
  });
  const client = await connectMcp((url, init) => mcp.fetch(new Request(url, init)));
  try {
    const result = await client.callTool({ name: "land_status" });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "Database unavailable" }]);
  } finally {
    await client.close();
  }
});
