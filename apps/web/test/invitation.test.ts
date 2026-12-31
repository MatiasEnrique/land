import { countRequests, disconnectNext, failNext, holdNext } from "./network";
import { askForLink, createTeam, expect, expireSession, invite, signIn, test } from "./people";
import { heading } from "./views";

test("an invited person signs in by mail and joins the team", async ({ arrive }) => {
  const owner = await arrive("ana");
  const guest = await arrive("bruno");
  const { page } = guest;
  await signIn(owner);
  const invitation = await invite(owner, guest, await createTeam(owner, "Plataforma"));

  await page.goto(invitation);
  await expect(page).toHaveURL("/sign-in?next=invite");
  await askForLink(page, guest.email);
  const link = await guest.mailbox.nextSignInLink();
  await page.goto(link);
  await expect(heading(page, "Te invitaron a Plataforma")).toBeVisible();
  // The identifier of the invitation stays out of every address of the page.
  await expect(page).toHaveURL("/invite");
  await expect(page.getByText(`La invitación es para ${guest.email}.`)).toBeVisible();

  await page.getByRole("button", { name: "Aceptar" }).click();
  await expect(page).toHaveURL("/team");
  await expect(heading(page, "Plataforma")).toBeVisible();
  await expect(page.getByText(owner.email)).toBeVisible();
});

test("joining a second team opens it", async ({ arrive }) => {
  const owner = await arrive("ana");
  const guest = await arrive("bruno");
  const { page } = guest;
  await signIn(owner);
  await signIn(guest);
  await createTeam(guest, "Soporte");
  const selections = countRequests(page, "/api/auth/organization/set-active");
  await page.goto(await invite(owner, guest, await createTeam(owner, "Plataforma")));
  await page.getByRole("button", { name: "Aceptar" }).click();
  await expect(heading(page, "Plataforma")).toBeVisible();
  await expect(page.getByText(owner.email)).toBeVisible();
  // The Worker already selected the team, so the page does not ask again.
  expect(selections()).toBe(0);
});

test("a sign-in link that was used still leads to the invitation", async ({ arrive }) => {
  const owner = await arrive("ana");
  const guest = await arrive("bruno");
  const { page } = guest;
  await signIn(owner);
  await page.goto(await invite(owner, guest, await createTeam(owner, "Plataforma")));
  await askForLink(page, guest.email);
  const link = await guest.mailbox.nextSignInLink();
  await page.goto(link);
  await expect(heading(page, "Te invitaron a Plataforma")).toBeVisible();
  await expireSession(guest);

  await page.goto(link);
  await expect(page.getByText("Ese enlace venció o ya se usó. Pedí otro.")).toBeVisible();
  await expect(page.getByText("Usá el correo que recibió la invitación")).toBeVisible();
  await askForLink(page, guest.email);
  await page.goto(await guest.mailbox.nextSignInLink());
  await expect(heading(page, "Te invitaron a Plataforma")).toBeVisible();
});

test("an invitation for another address lets the person change the account", async ({ arrive }) => {
  const owner = await arrive("ana");
  const guest = await arrive("bruno");
  const other = await arrive("carla");
  await signIn(owner);
  const invitation = await invite(owner, guest, await createTeam(owner, "Plataforma"));

  await signIn(other);
  await other.page.goto(invitation);
  await expect(heading(other.page, "Esta invitación no está disponible")).toBeVisible();
  await expect(other.page.getByText(`Entraste como ${other.email}.`)).toBeVisible();
  await other.page.getByRole("button", { name: "Cambiar de cuenta" }).click();
  await expect(other.page).toHaveURL("/sign-in?next=invite");

  // The same browser opens the invitation with the address that received it.
  await askForLink(other.page, guest.email);
  await other.page.goto(await guest.mailbox.nextSignInLink());
  await expect(heading(other.page, "Te invitaron a Plataforma")).toBeVisible();
});

test("a double click joins once and another tab finds the invitation closed", async ({
  arrive,
}) => {
  const owner = await arrive("ana");
  const guest = await arrive("bruno");
  const { page } = guest;
  await signIn(owner);
  await signIn(guest);
  const invitation = await invite(owner, guest, await createTeam(owner, "Plataforma"));
  const other = await page.context().newPage();
  await other.goto(invitation);
  await expect(heading(other, "Te invitaron a Plataforma")).toBeVisible();

  await page.goto(invitation);
  const requests = countRequests(page, "/api/auth/organization/accept-invitation");
  const request = await holdNext(page, "**/accept-invitation");
  await page.getByRole("button", { name: "Aceptar" }).dblclick();
  await request.arrived;
  await expect(page.getByRole("button", { name: "Rechazar" })).toBeDisabled();
  void request.release().catch(() => undefined);
  await expect(heading(page, "Plataforma")).toBeVisible();
  expect(requests()).toBe(1);

  await other.getByRole("button", { name: "Aceptar" }).click();
  await expect(heading(other, "Esta invitación no está disponible")).toBeFocused();
  await other.getByRole("link", { name: "Ir a mis equipos" }).click();
  await expect(heading(other, "Plataforma")).toBeVisible();
});

test("the owner can replace or revoke an invitation before it is accepted", async ({ arrive }) => {
  const owner = await arrive("ana");
  const guest = await arrive("bruno");
  const { page } = guest;
  await signIn(owner);
  await signIn(guest);
  const teamId = await createTeam(owner, "Plataforma");
  const first = await invite(owner, guest, teamId);
  const second = await invite(owner, guest, teamId);
  await page.goto(first);
  await expect(heading(page, "Esta invitación no está disponible")).toBeVisible();
  await page.goto(second);
  await expect(heading(page, "Te invitaron a Plataforma")).toBeVisible();

  await owner.page.goto("/team");
  await owner.page.getByRole("button", { name: `Revocar la invitación de ${guest.email}` }).click();
  await expect(owner.page.getByText("Revocaste la invitación")).toBeVisible();
  await page.getByRole("button", { name: "Rechazar" }).click();
  await expect(heading(page, "Esta invitación no está disponible")).toBeFocused();
});

test("a person can reject an invitation and keep the session", async ({ arrive }) => {
  const owner = await arrive("ana");
  const guest = await arrive("bruno");
  const { page } = guest;
  await signIn(owner);
  await signIn(guest);
  await page.goto(await invite(owner, guest, await createTeam(owner, "Plataforma")));
  await page.getByRole("button", { name: "Rechazar" }).click();
  await expect(heading(page, "Rechazaste la invitación")).toBeFocused();
  await page.getByRole("link", { name: "Ir a mis equipos" }).click();
  await expect(heading(page, "Creá tu equipo")).toBeVisible();
  await expect(page.getByText("Tenés una invitación")).toBeHidden();
});

test("an invitation can be answered again after a failure", async ({ arrive }) => {
  const owner = await arrive("ana");
  const guest = await arrive("bruno");
  const { page } = guest;
  await signIn(owner);
  await signIn(guest);
  const invitation = await invite(owner, guest, await createTeam(owner, "Plataforma"));

  await failNext(page, "**/api/invitation", 503, "temporarily_unavailable");
  await page.goto(invitation);
  await expect(heading(page, "No pudimos abrir esta página")).toBeFocused();
  await page.getByRole("button", { name: "Reintentar" }).click();
  await expect(heading(page, "Te invitaron a Plataforma")).toBeVisible();

  await disconnectNext(page, "**/reject-invitation");
  await page.getByRole("button", { name: "Rechazar" }).click();
  await expect(page.getByText("No pudimos comunicarnos con Land.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Rechazar" })).toBeFocused();

  await failNext(page, "**/accept-invitation", 409, "limit_reached");
  await page.getByRole("button", { name: "Aceptar" }).click();
  await expect(page.getByText("El equipo llegó a su límite de miembros.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Aceptar" })).toBeFocused();
  await page.getByRole("button", { name: "Aceptar" }).click();
  await expect(heading(page, "Plataforma")).toBeVisible();
});

test("someone who joined at the same time in another tab goes to the team", async ({ arrive }) => {
  const owner = await arrive("ana");
  const guest = await arrive("bruno");
  const { page } = guest;
  await signIn(owner);
  await signIn(guest);
  await page.goto(await invite(owner, guest, await createTeam(owner, "Plataforma")));
  await failNext(page, "**/accept-invitation", 409, "already_member");
  await page.getByRole("button", { name: "Aceptar" }).click();
  await expect(page).toHaveURL("/team");
});

test("a session that expires keeps the invitation", async ({ arrive }) => {
  const owner = await arrive("ana");
  const guest = await arrive("bruno");
  const { page } = guest;
  await signIn(owner);
  await signIn(guest);
  await page.goto(await invite(owner, guest, await createTeam(owner, "Plataforma")));
  await expect(heading(page, "Te invitaron a Plataforma")).toBeVisible();
  await expireSession(guest);
  await page.getByRole("button", { name: "Aceptar" }).click();
  await expect(heading(page, "Tu sesión venció")).toBeFocused();
  expect(await page.content()).not.toContain(guest.email);
  await page.getByRole("link", { name: "Entrar" }).click();
  await expect(page).toHaveURL("/sign-in?next=invite");
  await askForLink(page, guest.email);
  await page.goto(await guest.mailbox.nextSignInLink());
  await expect(heading(page, "Te invitaron a Plataforma")).toBeVisible();
});

test("the page that creates a team offers the invitation that waits", async ({ arrive }) => {
  const owner = await arrive("ana");
  const guest = await arrive("bruno");
  const { page } = guest;
  await signIn(owner);
  await signIn(guest);
  const teamId = await createTeam(owner, "Plataforma");
  await page.goto(await invite(owner, guest, teamId));
  await page.goto("/team");
  const accept = page.getByRole("button", { name: "Aceptar invitación" });
  await expect(
    page.getByRole("heading", { name: "Tenés una invitación a Plataforma" }),
  ).toBeVisible();

  // The owner invites again, so the one on the page is no longer valid.
  const second = await invite(owner, guest, teamId);
  await accept.click();
  await expect(page.getByText("La invitación ya no está disponible.")).toBeVisible();
  await expect(accept).toBeFocused();

  await page.goto(second);
  await page.goto("/team");
  await accept.click();
  await expect(heading(page, "Plataforma")).toBeFocused();
});
