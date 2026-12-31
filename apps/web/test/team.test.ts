import type { Page } from "@playwright/test";
import { tabTo } from "./keyboard";
import { failNext, holdNext } from "./network";
import { createTeam, expect, expireSession, invite, join, signIn, test } from "./people";
import type { Person } from "./people";
import { heading } from "./views";

const teamRequest = "**/api/auth/organization/get-full-organization*";

const removal = (page: Page, member: Person) =>
  page.getByRole("button", { name: `Retirar a ${member.email}` });
const revocation = (page: Page, guest: Person) =>
  page.getByRole("button", { name: `Revocar la invitación de ${guest.email}` });
const dialogButton = (page: Page, name: string) =>
  page.getByRole("dialog").getByRole("button", { name });

test("a person creates the first team and invites someone with the keyboard", async ({
  arrive,
}) => {
  const owner = await arrive("ana");
  const guest = await arrive("bruno");
  const { page } = owner;
  await signIn(owner);
  await page.goto("/team");
  await expect(heading(page, "Creá tu equipo")).toBeVisible();
  await tabTo(page, page.getByLabel("Nombre del equipo"));
  await page.keyboard.press("Enter");
  await expect(page.getByText("Escribí un nombre de hasta 80 caracteres.")).toBeVisible();
  await page.keyboard.type("Plataforma");
  await page.keyboard.press("Enter");
  await expect(heading(page, "Plataforma")).toBeFocused();
  await expect(page.getByText("No hay invitaciones pendientes.")).toBeVisible();

  const email = page.getByLabel("Correo");
  await tabTo(page, email);
  await page.keyboard.type("bruno@");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Escribí un correo válido.")).toBeVisible();
  await email.fill(guest.email);
  await page.keyboard.press("Enter");
  await expect(page.getByText(`Enviamos la invitación a ${guest.email}.`)).toBeVisible();
  await expect(revocation(page, guest)).toBeVisible();
  await expect(email).toBeFocused();
  await expect(email).toHaveValue("");

  // Inviting again replaces the invitation instead of adding one.
  await page.keyboard.type(guest.email);
  const reading = await holdNext(page, teamRequest);
  await page.keyboard.press("Enter");
  await reading.arrived;
  await reading.release();
  await expect(revocation(page, guest)).toHaveCount(1);

  await page.keyboard.type(owner.email);
  await page.keyboard.press("Enter");
  await expect(page.getByText("Esa cuenta ya es parte del equipo.")).toBeVisible();
});

test("a limit keeps the address of the invitation", async ({ arrive }) => {
  const owner = await arrive("ana");
  const { page } = owner;
  await signIn(owner);
  await createTeam(owner, "Plataforma");
  await page.goto("/team");
  const email = page.getByLabel("Correo");
  await email.fill("bruno@example.com");
  await failNext(page, "**/invite-member", 429, "rate_limited", { "Retry-After": "61" });
  await email.press("Enter");
  await expect(page.getByText("Esperá 2 minutos")).toBeVisible();
  await expect(email).toHaveValue("bruno@example.com");
  await failNext(page, "**/invite-member", 409, "limit_reached");
  await email.press("Enter");
  await expect(
    page.getByText("El equipo llegó a su límite de invitaciones pendientes."),
  ).toBeVisible();
  await expect(email).toHaveValue("bruno@example.com");
});

test("an invitation is revoked once, from any tab", async ({ arrive }) => {
  const owner = await arrive("ana");
  const guest = await arrive("bruno");
  const { page } = owner;
  await signIn(owner);
  await invite(owner, guest, await createTeam(owner, "Plataforma"));
  const other = await page.context().newPage();
  await Promise.all([page.goto("/team"), other.goto("/team")]);
  await expect(revocation(other, guest)).toBeVisible();

  await revocation(page, guest).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText(`Revocaste la invitación de ${guest.email}.`)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Invitaciones" })).toBeFocused();
  await expect(revocation(page, guest)).toHaveCount(0);

  await revocation(other, guest).click();
  await expect(
    other.getByText(`La invitación de ${guest.email} ya no estaba pendiente.`),
  ).toBeVisible();
  await expect(revocation(other, guest)).toHaveCount(0);
});

test("an old list of invitations does not replace a newer one", async ({ arrive }) => {
  const owner = await arrive("ana");
  const first = await arrive("bruno");
  const second = await arrive("carla");
  const { page } = owner;
  await signIn(owner);
  const teamId = await createTeam(owner, "Plataforma");
  await invite(owner, first, teamId);
  await invite(owner, second, teamId);
  await page.goto("/team");
  await expect(revocation(page, second)).toBeVisible();
  const oldList = await holdNext(page, teamRequest, { answered: true });
  await revocation(page, first).click();
  await oldList.arrived;
  await revocation(page, second).click();
  await expect(page.getByText("No hay invitaciones pendientes.")).toBeVisible();
  await oldList.release();
  await expect(page.getByText(`Revocaste la invitación de ${first.email}.`)).toBeVisible();
  await expect(page.getByText("No hay invitaciones pendientes.")).toBeVisible();
  await expect(revocation(page, second)).toHaveCount(0);
});

test("an invitation that expired is not listed", async ({ arrive }) => {
  const owner = await arrive("ana");
  const guest = await arrive("bruno");
  const { page } = owner;
  await signIn(owner);
  await invite(owner, guest, await createTeam(owner, "Plataforma"));
  await page.clock.setFixedTime(Date.now() + 49 * 60 * 60 * 1000);
  await page.goto("/team");
  await expect(page.getByText("No hay invitaciones pendientes.")).toBeVisible();
  await expect(revocation(page, guest)).toHaveCount(0);
});

test("removing a member asks first and ends their access", async ({ arrive }) => {
  const owner = await arrive("ana");
  const member = await arrive("bruno");
  const { page } = owner;
  await signIn(owner);
  await signIn(member);
  await join(owner, member, await createTeam(owner, "Plataforma"));
  const other = await page.context().newPage();
  await Promise.all([page.goto("/team"), other.goto("/team")]);
  await expect(page.getByText("No se puede retirar al único propietario")).toBeVisible();
  await expect(removal(page, owner)).toHaveCount(0);

  await removal(page, member).focus();
  await page.keyboard.press("Enter");
  await expect(dialogButton(page, "Cancelar")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(removal(page, member)).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(dialogButton(page, "Retirar")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByText(`Retiraste a ${member.email}.`)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Miembros" })).toBeFocused();
  await expect(removal(page, member)).toHaveCount(0);

  await member.page.goto("/team");
  await expect(heading(member.page, "Creá tu equipo")).toBeVisible();

  // The other tab was open before the removal.
  await removal(other, member).click();
  await dialogButton(other, "Retirar").click();
  await expect(other.getByText(`${member.email} ya no estaba en el equipo.`)).toBeVisible();
  await expect(removal(other, member)).toHaveCount(0);
});

test("the policy that the owner saves is the one that a member reads", async ({ arrive }) => {
  const owner = await arrive("ana");
  const member = await arrive("bruno");
  const { page } = owner;
  await signIn(owner);
  await signIn(member);
  await join(owner, member, await createTeam(owner, "Plataforma"));
  const policies = member.page.getByText(/^(Un commit por implementación|Conservar los commits)$/);
  await member.page.goto("/team");
  await expect(policies.filter({ visible: true })).toHaveText("Un commit por implementación");
  await expect(member.page.getByText("Solo la administración del equipo")).toBeVisible();
  await expect(
    member.page.getByRole("button", { name: /Invitar|Guardar|Retirar|Revocar/ }),
  ).toHaveCount(0);
  await expect(member.page.getByRole("heading", { name: "Invitaciones" })).toBeHidden();

  await page.goto("/team");
  await tabTo(page, page.getByRole("radio", { name: "Un commit por implementación" }));
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Política guardada: conservar los commits.")).toBeVisible();
  await member.page.reload();
  await expect(policies.filter({ visible: true })).toHaveText("Conservar los commits");

  await page.getByRole("radio", { name: "Un commit por implementación" }).check();
  await page.getByRole("button", { name: "Guardar política" }).click();
  await expect(page.getByText("Política guardada: un commit por implementación.")).toBeVisible();
});

test("an administrator manages a team with two owners", async ({ arrive }) => {
  const admin = await arrive("ana");
  const member = await arrive("bruno");
  const { page } = admin;
  await signIn(admin);
  await signIn(member);
  await join(admin, member, await createTeam(admin, "Plataforma"));
  // No operation of the site gives these roles, but the contract of the teams has them.
  await page.route(teamRequest, async (route) => {
    const response = await route.fetch();
    const body = (await response.text())
      .replaceAll('"role":"owner"', '"role":"admin"')
      .replaceAll('"role":"member"', '"role":"owner"');
    await route.fulfill({ response, body });
  });
  await page.goto("/team");
  await expect(page.getByRole("listitem").filter({ hasText: admin.email })).toContainText(
    "Administrador · Vos",
  );
  await expect(page.getByRole("listitem").filter({ hasText: member.email })).toContainText(
    "Propietario · No se puede retirar al único propietario",
  );
  await expect(removal(page, admin)).toBeVisible();
  await expect(removal(page, member)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Invitar" })).toBeVisible();
});

test("a change that fails is explained and can be repeated", async ({ arrive }) => {
  const owner = await arrive("ana");
  const member = await arrive("bruno");
  const guest = await arrive("carla");
  const { page } = owner;
  await signIn(owner);
  await signIn(member);
  const teamId = await createTeam(owner, "Plataforma");
  await join(owner, member, teamId);
  await invite(owner, guest, teamId);
  await page.goto("/team");

  await failNext(page, "**/remove-member", 409, "last_owner");
  await removal(page, member).click();
  await dialogButton(page, "Retirar").click();
  await expect(
    page.getByText("No se puede retirar al único propietario del equipo."),
  ).toBeVisible();
  await expect(removal(page, member)).toBeFocused();

  await failNext(page, "**/cancel-invitation", 503, "temporarily_unavailable");
  await revocation(page, guest).click();
  await expect(page.getByText("Algo salió mal. Probá de nuevo.")).toBeVisible();
  await expect(revocation(page, guest)).toBeFocused();

  const save = page.getByRole("button", { name: "Guardar política" });
  await page.route("**/organization/update", (route) => route.abort(), { times: 1 });
  await save.click();
  await expect(page.getByText("No pudimos comunicarnos con Land.")).toBeVisible();
  await save.click();
  await expect(page.getByText("Política guardada")).toBeVisible();
  await expect(page.getByText("No pudimos comunicarnos con Land.")).toBeHidden();
});

test("a team that cannot be read after a change can be opened again", async ({ arrive }) => {
  const owner = await arrive("ana");
  const member = await arrive("bruno");
  const guest = await arrive("carla");
  const { page } = owner;
  await signIn(owner);
  await signIn(member);
  const teamId = await createTeam(owner, "Plataforma");
  await join(owner, member, teamId);
  await invite(owner, guest, teamId);
  await page.goto("/team");
  const retry = page.getByRole("button", { name: "Reintentar" });

  await expect(revocation(page, guest)).toBeVisible();
  await failNext(page, teamRequest, 503, "temporarily_unavailable");
  await revocation(page, guest).click();
  await retry.click();
  await expect(page.getByText("No hay invitaciones pendientes.")).toBeVisible();

  await failNext(page, teamRequest, 503, "temporarily_unavailable");
  await page.getByLabel("Correo").fill(guest.email);
  await page.getByRole("button", { name: "Invitar" }).click();
  await retry.click();
  await expect(revocation(page, guest)).toBeVisible();

  await failNext(page, teamRequest, 503, "temporarily_unavailable");
  await removal(page, member).click();
  await dialogButton(page, "Retirar").click();
  await retry.click();
  await expect(heading(page, "Plataforma")).toBeFocused();
  await expect(removal(page, member)).toHaveCount(0);
});

test("creating a team can be repeated after a failure and asks for a session", async ({
  arrive,
}) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  await page.goto("/team");
  const name = page.getByLabel("Nombre del equipo");
  await failNext(page, "**/organization/create", 503, "temporarily_unavailable");
  await name.fill("Plataforma");
  await name.press("Enter");
  await expect(page.getByText("Algo salió mal. Probá de nuevo.")).toBeVisible();
  await expect(name).toBeFocused();
  await expect(name).toHaveValue("Plataforma");
  await failNext(page, "**/organization/create", 409, "limit_reached");
  await name.press("Enter");
  await expect(page.getByText("Llegaste al límite de equipos por persona.")).toBeVisible();
  await expireSession(person);
  await name.press("Enter");
  await expect(heading(page, "Tu sesión venció")).toBeFocused();
});

test("a person who moved to another control keeps the focus there", async ({ arrive }) => {
  const owner = await arrive("ana");
  const { page } = owner;
  await signIn(owner);
  await createTeam(owner, "Plataforma");
  await page.goto("/team");
  const saving = await holdNext(page, "**/organization/update");
  await page.getByRole("button", { name: "Guardar política" }).click();
  await saving.arrived;
  const email = page.getByLabel("Correo");
  await email.focus();
  await saving.release();
  await expect(page.getByText("Política guardada")).toBeVisible();
  await expect(email).toBeFocused();
});
