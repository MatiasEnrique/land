import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { origin } from "./environment";

/** The Worker limits what each network can do. The tests share one. */
export const randomAddress = () => `10.${[...randomBytes(3)].join(".")}`;

export type McpClient = Awaited<ReturnType<typeof startMcpClient>>;

/**
 * An MCP client as Land sees it: it registers, opens the browser and receives the answer in its
 * own address. Its page says how the connection ended.
 */
export async function startMcpClient() {
  const pending = new Map<string, { clientId: string; verifier: string }>();

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", origin);
    if (url.pathname !== "/callback") {
      response.writeHead(404).end();
      return;
    }
    void receiveAnswer(url.searchParams).then((result) =>
      response.writeHead(200, { "Content-Type": "text/plain" }).end(result),
    );
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- It listens on a port.
  const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;

  /** The connection exists only after the client exchanges its code. */
  async function receiveAnswer(answer: URLSearchParams) {
    const authorization = pending.get(answer.get("state") ?? "");
    const code = answer.get("code");
    if (authorization === undefined || code === null) {
      return `Client rejected: ${answer.get("error")}`;
    }
    const tokens = await fetch(`${origin}/api/auth/oauth2/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: authorization.clientId,
        code_verifier: authorization.verifier,
        resource: `${origin}/mcp`,
      }),
    });
    return tokens.ok ? "Client connected" : `Client got ${tokens.status} for its code`;
  }

  return {
    redirectUri,

    /** Registers the client and returns the address that it opens in the browser. */
    async startAuthorization(name?: string) {
      const registration = await fetch(`${origin}/api/auth/oauth2/register`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": randomAddress(),
        },
        body: JSON.stringify({ client_name: name, redirect_uris: [redirectUri] }),
      });
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- RFC 7591 names the field.
      const { client_id: clientId } = (await registration.json()) as { client_id: string };
      const verifier = randomBytes(32).toString("base64url");
      const state = randomUUID();
      pending.set(state, { clientId, verifier });
      const query = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        state,
        resource: `${origin}/mcp`,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
      });
      return `${origin}/api/auth/oauth2/authorize?${query}`;
    },

    stop: () => server.close(),
  };
}
