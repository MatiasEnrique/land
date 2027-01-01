import type { Page } from "@playwright/test";
import { tabTo } from "./keyboard";
import { failNext, holdNext } from "./network";
import { createTeam, expect, expireSession, join, signIn, test } from "./people";
import type { Person } from "./people";
import { heading } from "./views";

const reviews = (page: Page) => page.getByRole("region", { name: "Revisión" });
const choice = (page: Page, member: Person) =>
  reviews(page).getByRole("checkbox", { name: member.email });
const setting = "**/reviewed-members/*";

test("the owner chooses whose changes are reviewed, with the keyboard", async ({ arrive }) => {
  const owner = await arrive("ana");
  const member = await arrive("bruno");
  const { page } = owner;
  await signIn(owner);
  await signIn(member);
  await join(owner, member, await createTeam(owner, "Plataforma"));
  await page.goto("/team");
  await expect(choice(page, member)).toBeEnabled();
  await expect(choice(page, member)).not.toBeChecked();

  await tabTo(page, choice(page, member));
  await page.keyboard.press("Space");
  await expect(
    page.getByText(`Los próximos cambios de ${member.email} pasan por revisión.`),
  ).toBeVisible();
  await expect(choice(page, member)).toBeFocused();
  await page.reload();
  await expect(choice(page, member)).toBeChecked();
  await expect(choice(page, owner)).not.toBeChecked();

  await choice(page, member).click();
  await expect(
    page.getByText(`Los próximos cambios de ${member.email} van directo a la integración.`),
  ).toBeVisible();
  await page.reload();
  await expect(choice(page, member)).toBeEnabled();
  await expect(choice(page, member)).not.toBeChecked();

  await member.page.goto("/team");
  await expect(member.page.getByText("Solo la administración del equipo")).toBeVisible();
  await expect(reviews(member.page)).toBeHidden();
});

test("a failure leaves the choice as it was", async ({ arrive }) => {
  const owner = await arrive("ana");
  const { page } = owner;
  await signIn(owner);
  await createTeam(owner, "Plataforma");
  await failNext(page, "**/reviewed-members", 503, "temporarily_unavailable");
  await page.goto("/team");
  await expect(reviews(page).getByText("Algo salió mal. Probá de nuevo.")).toBeVisible();
  // Without an answer, the page cannot tell what it would change.
  await expect(choice(page, owner)).toBeDisabled();

  await page.reload();
  await expect(choice(page, owner)).toBeEnabled();
  await failNext(page, setting, 503, "temporarily_unavailable");
  await choice(page, owner).click();
  await expect(reviews(page).getByText("Algo salió mal. Probá de nuevo.")).toBeVisible();
  await expect(choice(page, owner)).not.toBeChecked();

  const saving = await holdNext(page, setting);
  await choice(page, owner).click();
  await saving.arrived;
  await expect(choice(page, owner)).toBeDisabled();
  await saving.release();
  await expect(choice(page, owner)).toBeEnabled();
  await expect(choice(page, owner)).toBeChecked();

  await expireSession(owner);
  await choice(page, owner).click();
  await expect(heading(page, "Tu sesión venció")).toBeFocused();
});

test("reading the members again keeps a choice on its way", async ({ arrive }) => {
  const owner = await arrive("ana");
  const member = await arrive("bruno");
  const { page } = owner;
  await signIn(owner);
  await signIn(member);
  const teamId = await createTeam(owner, "Plataforma");
  await page.goto("/team");
  await expect(choice(page, owner)).toBeEnabled();

  const saving = await holdNext(page, setting);
  await choice(page, owner).click();
  await saving.arrived;
  await join(owner, member, teamId);
  await page.getByLabel("Correo").fill("carla@land.test");
  await page.getByRole("button", { name: "Invitar" }).click();
  await expect(choice(page, member)).toBeEnabled();
  await expect(choice(page, owner)).toBeDisabled();

  await choice(page, member).focus();
  await saving.release();
  await expect(choice(page, owner)).toBeEnabled();
  await expect(choice(page, owner)).toBeChecked();
  await expect(choice(page, member)).toBeFocused();
});
