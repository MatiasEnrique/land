import { z } from "zod";

const REUSE_MS = 60 * 1000;

const tokenHeader = z.object({ kid: z.string() });

/** What this instance already read from each database. */
const known = new WeakMap<D1Database, { keys: Array<SigningKey>; readAt: number }>();

/** A row of `jwks`, in the format of the provider. */
export interface SigningKey {
  id: string;
  publicKey: string;
  privateKey: string;
  createdAt: Date;
  expiresAt?: Date;
}

/**
 * The public keys that verify the token of a request. Every call needs them and they almost
 * never change, so an instance reuses them for one minute or until a token names another key.
 * Only the result is shared: a pending read would die with the request that started it.
 */
export async function readSigningKeys(
  database: D1Database,
  request: Request,
  read: () => Promise<Array<SigningKey>>,
) {
  const cached = known.get(database);
  if (cached !== undefined && Date.now() - cached.readAt < REUSE_MS) {
    const id = readKeyId(request);
    if (cached.keys.some((key) => key.id === id)) {
      return cached.keys;
    }
  }
  const keys = await read();
  known.set(database, { keys, readAt: Date.now() });
  return keys;
}

/** The key that a bearer token says it uses. The provider checks the signature later. */
function readKeyId(request: Request) {
  const [, header = ""] =
    /^Bearer ([\w-]+)\./i.exec(request.headers.get("Authorization") ?? "") ?? [];
  try {
    const text = atob(header.replaceAll("-", "+").replaceAll("_", "/"));
    return tokenHeader.parse(JSON.parse(text)).kid;
  } catch {
    return null;
  }
}
