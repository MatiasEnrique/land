import type { Queue } from "../db/schema";

/** What Land tells the agent that waits for a queue. It lists that queue to know the rest. */
export type WebhookEvent =
  | { event: "queued"; queue: Queue; repo: string; target_ref: string }
  // Land sends it before it stores an address, to know that someone answers there.
  | { event: "test" };

/** Call the address once and return whether it accepted the call. */
export async function callWebhook(url: string, event: WebhookEvent) {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "Land" },
      body: JSON.stringify(event),
      // The address was checked. The one in a redirect was not.
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    // The message can carry the address, which works as a password.
    return false;
  }
}
