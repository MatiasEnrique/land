import type { z } from "zod";

/** Bytes that Land reads at most from a request body. */
export const BODY_LIMIT = 64 * 1024;

const errorStatus = {
  invalid_input: 400,
  authorization_expired: 400,
  session_required: 401,
  forbidden: 403,
  not_found: 404,
  invitation_unavailable: 404,
  method_not_allowed: 405,
  already_member: 409,
  last_owner: 409,
  session_changed: 409,
  limit_reached: 409,
  too_large: 413,
  webhook_failed: 422,
  rate_limited: 429,
  temporarily_unavailable: 503,
} as const;

export type HttpErrorCode = keyof typeof errorStatus;

export function errorResponse(code: HttpErrorCode, headers: HeadersInit = {}) {
  return Response.json({ code }, { status: errorStatus[code], headers });
}

/**
 * Who sends a request, to limit how often. An IPv6 user has a whole network, so the last half
 * of the address does not count.
 */
export function readNetwork(request: Request) {
  const address = request.headers.get("CF-Connecting-IP") ?? "local";
  if (!address.includes(":")) {
    return address;
  }
  // "::" stands for as many zeros as the address lacks, and they can be in either half.
  const [start = [], end = []] = address
    .split("::")
    .map((side) => side.split(":").filter((group) => group !== ""));
  const zeros = Array.from({ length: 8 - start.length - end.length }, () => "0");
  return [...start, ...zeros, ...end].slice(0, 4).join(":");
}

/** Read the body, or return null as soon as it exceeds the limit. */
export async function readBody(request: Request) {
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  const body: ReadableStream<Uint8Array> | null = request.body;
  for await (const chunk of body ?? []) {
    size += chunk.byteLength;
    if (size > BODY_LIMIT) {
      return null;
    }
    chunks.push(chunk);
  }
  return new Blob(chunks).arrayBuffer();
}

/** The same request with a body that was already read. */
export function withBody(request: Request, body: ArrayBuffer | string, headers = request.headers) {
  const next = new Headers(headers);
  next.delete("Content-Length");
  const isEmpty = typeof body === "string" ? body === "" : body.byteLength === 0;
  return new Request(request.url, {
    method: request.method,
    headers: next,
    body: isEmpty ? null : body,
  });
}

/** Parse a JSON body with its schema. Return null when it is not what Land expects. */
export function parseJson<T>(body: ArrayBuffer, schema: z.ZodType<T>) {
  try {
    return schema.parse(JSON.parse(new TextDecoder().decode(body)));
  } catch {
    return null;
  }
}

/** Headers of every response that the Worker generates. Assets have theirs in `_headers`. */
export function protect(response: Response) {
  const headers = new Headers(response.headers);
  headers.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Strict-Transport-Security", "max-age=31536000");
  headers.set("X-Content-Type-Options", "nosniff");
  if (!headers.has("Cache-Control")) {
    headers.set("Cache-Control", "no-store");
  }
  return new Response(response.body, { status: response.status, headers });
}
