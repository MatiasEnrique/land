import { afterEach, expect, it, vi } from "vitest";
import { callWebhook } from "./call";

const url = "https://hooks.example.com/secreto";

afterEach(() => vi.restoreAllMocks());

it("sends one JSON message, without following redirects or waiting forever", async () => {
  const send = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("listo"));
  const event = {
    event: "queued",
    queue: "merge",
    repo: "github.com/a/b",
    target_ref: "refs/heads/main",
  } as const;
  expect(await callWebhook(url, event)).toBe(true);
  expect(send).toHaveBeenCalledExactlyOnceWith(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": "Land" },
    body: JSON.stringify(event),
    redirect: "manual",
    signal: expect.any(AbortSignal),
  });
});

it.each([204, 302, 404, 500])("says whether the status %i accepts the call", async (status) => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status }));
  expect(await callWebhook(url, { event: "test" })).toBe(status === 204);
});

it("does not throw when nobody answers", async () => {
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error(`Could not reach ${url}`));
  expect(await callWebhook(url, { event: "test" })).toBe(false);
});
