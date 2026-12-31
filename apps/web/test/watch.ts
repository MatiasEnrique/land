import type { BrowserContext } from "@playwright/test";

/** Every injected failure carries this text. No page may show it. */
export const internalText = "SERVER_INTERNAL_TEXT";

/**
 * Collects what no page may do, whatever the test looks at: break the CSP, throw, scroll sideways
 * or show a value that is not for the person.
 */
export async function watch(context: BrowserContext) {
  const problems: Array<string> = [];
  context.on("console", (message) => {
    // The browser also reports every failed request here. Some tests cause them on purpose.
    if (message.type() === "error" && !message.text().startsWith("Failed to load resource")) {
      problems.push(message.text());
    }
  });
  context.on("weberror", (error) => problems.push(String(error.error().stack)));
  await context.addInitScript(inspectEveryState, internalText);

  return async () => {
    for (const page of context.pages()) {
      // The last change of the page is inspected in its next frame.
      await page.evaluate(() => new Promise(requestAnimationFrame));
    }
    return problems;
  };
}

/** Runs in the page. It looks at the document each time that a change is about to be painted. */
function inspectEveryState(forbidden: string) {
  const unexpected = new RegExp(String.raw`${forbidden}|undefined|null|NaN|\[object`);
  const inspect = () => {
    const { clientWidth, scrollWidth } = document.documentElement;
    const text = document.querySelector("body")?.innerText ?? "";
    if (scrollWidth > clientWidth) {
      console.error(
        `${location.pathname} scrolls ${scrollWidth - clientWidth}px sideways: ${text}`,
      );
    }
    if (unexpected.test(text)) {
      console.error(`${location.pathname} shows an internal value: ${text}`);
    }
  };
  new MutationObserver(() => requestAnimationFrame(inspect)).observe(document, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  });
}
