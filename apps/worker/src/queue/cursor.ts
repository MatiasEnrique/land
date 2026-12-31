/** What a cursor is valid for: the operation, the team and the filters. */
export type CursorScope = Array<string | null>;

const SIGNATURE_BYTES = 32;
const encoder = new TextEncoder();

/** Build an opaque cursor that continues after `sortKey` in the same scope. */
export async function signCursor(secret: string, scope: CursorScope, sortKey: string) {
  const signature = await crypto.subtle.sign(
    "HMAC",
    await signingKey(secret),
    signedMessage(scope, sortKey),
  );
  return encodeBase64Url([...new Uint8Array(signature), ...encoder.encode(sortKey)]);
}

/** Return the sort key, or undefined if Land did not sign this cursor for this scope. */
export async function openCursor(secret: string, scope: CursorScope, cursor: string) {
  const bytes = decodeBase64Url(cursor);
  if (bytes === undefined) {
    return undefined;
  }
  const sortKey = new TextDecoder().decode(bytes.subarray(SIGNATURE_BYTES));
  const valid = await crypto.subtle.verify(
    "HMAC",
    await signingKey(secret),
    bytes.subarray(0, SIGNATURE_BYTES),
    signedMessage(scope, sortKey),
  );
  return valid ? sortKey : undefined;
}

function signedMessage(scope: CursorScope, sortKey: string) {
  return encoder.encode(JSON.stringify([scope, sortKey]));
}

/** The label separates this key from any other use of the same secret. */
async function signingKey(secret: string) {
  const material = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(),
      info: encoder.encode("land queue cursor v1"),
    },
    material,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

function encodeBase64Url(bytes: Array<number>) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function decodeBase64Url(text: string) {
  let bytes: Array<number>;
  try {
    const decoded = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
    bytes = Array.from(decoded, (character) => character.charCodeAt(0));
  } catch {
    return undefined;
  }
  // `atob` ignores spaces, padding and unused bits. Accept only the text Land produced.
  return encodeBase64Url(bytes) === text ? Uint8Array.from(bytes) : undefined;
}
