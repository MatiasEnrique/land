import {
  Client,
  StreamableHTTPClientTransport,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/client";
import type { JSONObject } from "@modelcontextprotocol/client";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/client/validators/cf-worker";
import { expect } from "vitest";
import { z } from "zod";
import { errorCodes } from "../src/queue/result";

/** Every protocol revision the SDK can negotiate. The first one has no `initialize`. */
export const revisions = ["2026-07-28", ...SUPPORTED_PROTOCOL_VERSIONS];

interface ConnectOptions {
  baseUrl?: string;
  /** Sent as a bearer token in every request. */
  token?: string;
  /** Speak only this protocol revision. By default the client starts with its latest 2025 one. */
  revision?: string;
}

/** Connect a client to a handler in this process or to a server over HTTP. */
export async function connectMcp(
  fetch: typeof globalThis.fetch,
  { baseUrl = "http://localhost:4321", token, revision }: ConnectOptions = {},
) {
  const client = new Client(
    { name: "land-test", version: "0.1.0" },
    revision === undefined ? {} : speakOnly(revision),
  );
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", baseUrl), {
    fetch,
    ...(token !== undefined && {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  });
  await client.connect(transport);
  return client;
}

function speakOnly(revision: string) {
  return SUPPORTED_PROTOCOL_VERSIONS.includes(revision)
    ? { supportedProtocolVersions: [revision] }
    : { versionNegotiation: { mode: { pin: revision } } };
}

const toolResult = z.union([
  z.strictObject({ ok: z.literal(true), data: z.record(z.string(), z.json()) }),
  z.strictObject({
    ok: z.literal(false),
    error: z.strictObject({ code: z.enum(errorCodes), retryable: z.boolean() }),
  }),
]);

/**
 * Call a queue tool and return its result. Check what every result must meet: one text block
 * equal to the structured content, `isError` only on errors and the published output schema.
 * The SDK does not validate the output of an error.
 */
export async function callTool(client: Client, name: string, input: JSONObject) {
  const { content, isError, structuredContent } = await client.callTool({ name, arguments: input });
  const result = toolResult.parse(structuredContent, { error: () => JSON.stringify(content) });
  expect(content).toEqual([{ type: "text", text: JSON.stringify(structuredContent) }]);
  expect(isError === true).toBe(!result.ok);
  const { tools } = await client.listTools();
  const schema = tools.find((tool) => tool.name === name)?.outputSchema;
  expect(schema !== undefined && isValid(schema, structuredContent)).toBe(true);
  return result;
}

/** Whether a value meets a JSON Schema published by `tools/list`. */
export function isValid(schema: object, value: unknown) {
  return new CfWorkerJsonSchemaValidator().getValidator(schema)(value).valid;
}
