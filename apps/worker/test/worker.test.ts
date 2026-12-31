import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";

const endpoint = new URL("https://land.test/mcp");

it("reports the Worker health", async () => {
  const response = await exports.default.fetch("https://land.test/health");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "ok" });
});

it("rejects cross-origin MCP requests", async () => {
  const response = await exports.default.fetch(endpoint, {
    method: "POST",
    headers: { Origin: "https://other.test" },
  });
  expect(response.status).toBe(403);
});

it("discovers the read-only tool and checks D1 over MCP", async () => {
  const client = new Client({ name: "land-test", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: (url, init) => exports.default.fetch(url, init),
  });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["land_status"]);
    const result = await client.callTool({ name: "land_status" });
    expect(result.content).toEqual([{ type: "text", text: "ok" }]);
  } finally {
    await client.close();
  }
});
