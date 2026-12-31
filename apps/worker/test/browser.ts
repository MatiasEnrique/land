import { exports } from "cloudflare:workers";
import { vi } from "vitest";

export const ORIGIN = "http://localhost:4321";

/**
 * A browser context: it keeps cookies, sends its origin on writes and never follows redirects.
 * Each one has its own address, because Land limits the links that a network can ask for.
 */
export function openBrowser(address: string = crypto.randomUUID()) {
  const cookies = new Map<string, string>();

  async function request(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set("CF-Connecting-IP", address);
    if (cookies.size > 0) {
      headers.set("Cookie", [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));
    }
    if (init.method !== undefined && !headers.has("Origin")) {
      headers.set("Origin", ORIGIN);
    }
    const response = await exports.default.fetch(new URL(path, ORIGIN), {
      ...init,
      headers,
      redirect: "manual",
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair = ""] = cookie.split(";");
      const separator = pair.indexOf("=");
      const value = pair.slice(separator + 1);
      if (value === "") {
        cookies.delete(pair.slice(0, separator));
      } else {
        cookies.set(pair.slice(0, separator), value);
      }
    }
    return response;
  }

  return {
    cookies,
    request,
    get: (path: string) => request(path),
    post: (path: string, body: unknown) =>
      request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
  };
}

export type Browser = ReturnType<typeof openBrowser>;

/** Run an action and return the links of the mail that it printed in the local terminal. */
export async function readMail<T>(action: () => Promise<T>) {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    await action();
    return log.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes("[correo local]"))
      .map((mail) => ({ mail, link: /https?:\/\/\S+/.exec(mail)?.[0] ?? "" }));
  } finally {
    log.mockRestore();
  }
}

/** Sign in by email and return the browser and where the link leads. */
export async function signIn(email: string, browser = openBrowser(), body: object = {}) {
  const [message] = await readMail(() =>
    browser.post("/api/auth/sign-in/magic-link", { email, ...body }),
  );
  if (message === undefined) {
    throw new Error("No mail was sent");
  }
  const response = await browser.get(message.link);
  return { browser, link: message.link, location: response.headers.get("Location") };
}

/** Create a team from the web and return its ID. */
export async function createTeamAs(browser: Browser, name: string) {
  const response = await browser.post("/api/auth/organization/create", { name, slug: "auto" });
  const { id } = await response.json<{ id: string }>();
  return id;
}

/** Invite an address and return the link of the mail. */
export async function invite(browser: Browser, organizationId: string, email: string) {
  const [message] = await readMail(() =>
    browser.post("/api/auth/organization/invite-member", { email, role: "member", organizationId }),
  );
  if (message === undefined) {
    throw new Error("No invitation was sent");
  }
  return { link: message.link, invitationId: message.link.split("/").at(-1) ?? "" };
}

/** Invite an address, sign in as its owner and accept. */
export async function joinAs(owner: Browser, organizationId: string, email: string) {
  const { invitationId } = await invite(owner, organizationId, email);
  const { browser } = await signIn(email);
  await browser.post("/api/auth/organization/accept-invitation", { invitationId });
  return browser;
}
