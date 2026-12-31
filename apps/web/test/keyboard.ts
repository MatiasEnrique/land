import type { Locator, Page } from "@playwright/test";

const LIMIT = 40;

/** Presses Tab until the focus reaches a control, as a person without a mouse does. */
export async function tabTo(page: Page, control: Locator) {
  for (let step = 0; step < LIMIT; step += 1) {
    await page.keyboard.press("Tab");
    if (await control.evaluate((node) => node === document.activeElement)) {
      return;
    }
  }
  throw new Error(`Tab does not reach ${control.toString()}`);
}
