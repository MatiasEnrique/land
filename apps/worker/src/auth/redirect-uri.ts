const LOOPBACK_CALLBACK =
  /^http:\/\/(127\.0\.0\.1|localhost)(:[1-9]\d{0,4})?\/callback(\/[A-Za-z0-9_-]{1,128})?$/;
const HOSTED_CALLBACKS = new Set(["https://antigravity.google/oauth-callback"]);

/** The return addresses of the clients that Land supports. See docs/specs/security.md. */
export function isAllowedRedirectUri(uri: string) {
  return HOSTED_CALLBACKS.has(uri) || (LOOPBACK_CALLBACK.test(uri) && URL.canParse(uri));
}
