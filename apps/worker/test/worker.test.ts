import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { connectMcp } from "./mcp-client";

it("reports the Worker health", async () => {
  const response = await exports.default.fetch("https://land.test/health");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "ok" });
});

it.each(["GET", "POST"])(
  "keeps the local MCP diagnostic off public hosts for %s",
  async (method) => {
    const response = await exports.default.fetch("https://land.test/mcp", { method });
    expect(response.status).toBe(404);
  },
);

it("rejects cross-origin MCP requests", async () => {
  const response = await exports.default.fetch("http://localhost:8787/mcp", {
    method: "POST",
    headers: { Origin: "https://other.test" },
  });
  expect(response.status).toBe(403);
});

it("discovers the read-only tool and checks D1 over MCP", async () => {
  const client = await connectMcp((url, init) => exports.default.fetch(url, init));
  try {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["land_status"]);
    const result = await client.callTool({ name: "land_status" });
    expect(result.content).toEqual([{ type: "text", text: "ok" }]);
  } finally {
    await client.close();
  }
});
