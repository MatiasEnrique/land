import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

export async function connectMcp(fetch: typeof globalThis.fetch) {
  const client = new Client({ name: "land-test", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL("https://land.test/mcp"), { fetch });
  await client.connect(transport);
  return client;
}
