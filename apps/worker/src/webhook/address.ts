const publicHost = /^([a-z0-9-]+\.)+[a-z][a-z0-9-]*$/;

/**
 * Return the address if Land can call it: a public site over HTTPS, by name and in its usual
 * port. A local installation also calls its own machine. Return null for the others.
 */
export function parseAddress(value: string, origin: string) {
  const land = new URL(origin);
  const url = URL.parse(value);
  if (url === null || value.length > 2048 || url.host === land.host) {
    return null;
  }
  if (url.username !== "" || url.password !== "") {
    return null;
  }
  const isLocal = land.hostname === "localhost" && url.hostname === "localhost";
  const isPublic = url.protocol === "https:" && url.port === "" && publicHost.test(url.hostname);
  return isLocal || isPublic ? url : null;
}
