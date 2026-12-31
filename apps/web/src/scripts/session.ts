import { authClient } from "./auth-client";
import { askProvider, explain } from "./outcome";
import type { Failure, Outcome } from "./outcome";
import { announce, clearPrivateData, element, showView } from "./view";

export interface Session {
  userId: string;
  email: string;
  activeTeamId: string | null;
}

/** The query that Better Auth signed for a client that waits for authorization, byte by byte. */
export function pendingAuthorization(): string | null {
  return new URLSearchParams(location.search).has("sig") ? location.search.slice(1) : null;
}

/** Where to sign in and come back to this page. The return page is a name, never a URL. */
export function signInPath(): string {
  const authorization = pendingAuthorization();
  if (authorization !== null) {
    return `/sign-in?${authorization}`;
  }
  if (location.pathname === "/invite") {
    return "/sign-in?next=invite";
  }
  if (location.pathname === "/connect") {
    return "/sign-in?next=connect";
  }
  return "/sign-in";
}

export async function readSession(): Promise<Outcome<Session | null>> {
  const reply = await askProvider((fetchOptions) => authClient.getSession({ fetchOptions }));
  if (!reply.ok || reply.data === null) {
    return reply.ok ? { ok: true, data: null } : reply;
  }
  const { user, session } = reply.data;
  return {
    ok: true,
    data: {
      userId: user.id,
      email: user.email,
      activeTeamId: session.activeOrganizationId ?? null,
    },
  };
}

/** The account that the page shows. Null if it shows none. */
let shownUserId: string | null = null;
let accountCheck: Promise<void> | null = null;

/** Returns null after taking the person to sign in or explaining why the page cannot open. */
export async function requireSession(retry: () => Promise<void>): Promise<Session | null> {
  const reply = await readSession();
  if (!reply.ok) {
    showProblem(reply.failure, retry);
    return null;
  }
  if (reply.data === null) {
    location.replace(signInPath());
    return null;
  }
  shownUserId = reply.data.userId;
  return reply.data;
}

/** Another tab can change the account. Then this never resolves, because the page is leaving. */
export async function confirmAccount(): Promise<void> {
  const reply = await readSession();
  if (reply.ok && reply.data?.userId !== shownUserId) {
    location.reload();
    await new Promise(() => {});
  }
}

/** Resolves when the page may act for its account. */
export async function accountConfirmed(): Promise<void> {
  await accountCheck;
}

function checkOnReturn(): void {
  if (shownUserId !== null && document.visibilityState === "visible") {
    accountCheck ??= confirmAccount().finally(() => {
      accountCheck = null;
    });
  }
}

addEventListener("focus", checkOnReturn);
document.addEventListener("visibilitychange", checkOnReturn);

export function showExpiredSession(): void {
  shownUserId = null;
  clearPrivateData();
  for (const account of document.querySelectorAll<HTMLElement>("[data-account], [data-identity]")) {
    account.hidden = true;
  }
  element<HTMLAnchorElement>("[data-sign-in]").href = signInPath();
  showView("expired", "move-focus");
}

export function showProblem(failure: Failure, retry: () => Promise<void>): void {
  if (failure.code === "session_required") {
    showExpiredSession();
    return;
  }
  element("[data-problem]").textContent = explain(failure);
  element<HTMLButtonElement>("[data-retry]").onclick = () => {
    showView("loading", "keep-focus");
    void retry();
  };
  showView("problem", "move-focus");
}

export async function signOut(message: HTMLElement): Promise<void> {
  const reply = await askProvider((fetchOptions) => authClient.signOut({ fetchOptions }));
  if (!reply.ok) {
    announce(message, explain(reply.failure), "error");
    return;
  }
  clearPrivateData();
  showView("loading", "keep-focus");
  location.assign(signInPath());
}

// Going back restores the page as it was, even after closing the session. Load it again.
addEventListener("pageshow", (event) => {
  if (event.persisted) {
    location.reload();
  }
});
