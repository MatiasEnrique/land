import type { Page } from "@playwright/test";

/** The title of what a page shows. "Te invitaron a Plataforma" is not the page of "Plataforma". */
export const heading = (page: Page, name: string) =>
  page.getByRole("heading", { level: 1, name, exact: true });
