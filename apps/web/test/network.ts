import type { Page } from "@playwright/test";
import { internalText } from "./watch";

type Address = string | RegExp;

/** Answers the next request to an address with an error, as the Worker writes them. */
export function failNext(
  page: Page,
  address: Address,
  status: number,
  code: string,
  headers: Record<string, string> = {},
) {
  return page.route(
    address,
    (route) => route.fulfill({ status, headers, json: { code, message: internalText } }),
    { times: 1 },
  );
}

export function disconnectNext(page: Page, address: Address) {
  return page.route(address, (route) => route.abort(), { times: 1 });
}

/**
 * Stops the next request to an address until the test lets it continue. It can wait before it
 * reaches the Worker, or come back with an answer that is already old.
 */
export async function holdNext(
  page: Page,
  address: Address,
  { answered = false }: { answered?: boolean } = {},
) {
  const arrival = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  await page.route(
    address,
    async (route) => {
      const response = answered ? await route.fetch() : null;
      arrival.resolve();
      await gate.promise;
      await (response === null ? route.continue() : route.fulfill({ response }));
    },
    { times: 1 },
  );
  return {
    arrived: arrival.promise,
    /** Resolves when the page had the answer and the time to act on it. */
    async release() {
      const answer = page.waitForResponse(address);
      gate.resolve();
      await (await answer).finished();
      await page.evaluate(() => new Promise(requestAnimationFrame));
    },
  };
}

/** Counts the requests to an address from now on. */
export function countRequests(page: Page, path: string) {
  const requests: Array<string> = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith(path)) {
      requests.push(request.url());
    }
  });
  return () => requests.length;
}
