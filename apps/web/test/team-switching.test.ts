import type { Page } from "@playwright/test";
import { countRequests, disconnectNext, failNext, holdNext } from "./network";
import { createTeam, expect, expireSession, join, removeMember, signIn, test } from "./people";
import type { Person } from "./people";
import { heading } from "./views";

const listRequest = "**/api/auth/organization/list";
const teamRequest = "**/api/auth/organization/get-full-organization*";

const switcher = (page: Page) => page.getByLabel("Cambiar de equipo");

/** Someone who belongs to the team of the owner and has another one, which the page opens. */
async function belongToTwoTeams(owner: Person, member: Person) {
  await signIn(owner);
  await signIn(member);
  const teamId = await createTeam(owner, "Equipo A");
  await join(owner, member, teamId);
  await createTeam(member, "Equipo B");
  await member.page.goto("/team");
  await expect(heading(member.page, "Equipo B")).toBeVisible();
  await expect(member.page.getByRole("heading", { name: "Invitaciones" })).toBeVisible();
  return teamId;
}

test("a late answer of the previous team never replaces the chosen one", async ({ arrive }) => {
  const owner = await arrive("ana");
  const member = await arrive("bruno");
  const { page } = member;
  await belongToTwoTeams(owner, member);
  const teamA = await holdNext(page, teamRequest);
  await switcher(page).focus();
  await switcher(page).selectOption("Equipo A");
  await teamA.arrived;
  await expect(page.getByText("Cargando el equipo…")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Miembros" })).toBeHidden();

  await switcher(page).selectOption("Equipo B");
  await expect(page.getByRole("heading", { name: "Invitaciones" })).toBeVisible();
  await teamA.release();
  await expect(heading(page, "Equipo B")).toBeVisible();
  await expect(page.getByText(owner.email)).toBeHidden();
  await expect(switcher(page)).toBeFocused();
});

test("a late failure of the previous team says nothing on the chosen one", async ({ arrive }) => {
  const owner = await arrive("ana");
  const member = await arrive("bruno");
  const { page } = member;
  await belongToTwoTeams(owner, member);
  const answer = Promise.withResolvers<void>();
  for (const address of ["**/organization/update", "**/organization/cancel-invitation"]) {
    await page.route(address, async (route) => {
      await answer.promise;
      await route.fulfill({ status: 403, json: { code: "forbidden" } });
    });
  }
  const failed = page.waitForResponse("**/organization/update");
  await page.getByRole("button", { name: "Guardar política" }).click();
  await switcher(page).selectOption("Equipo A");
  await expect(page.getByText(owner.email)).toBeVisible();
  answer.resolve();
  await (await failed).finished();
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(heading(page, "Equipo A")).toBeVisible();
  await expect(page.getByText("Cambió tu acceso")).toBeHidden();
});

test("a late change of the previous team is not announced on the chosen one", async ({
  arrive,
}) => {
  const owner = await arrive("ana");
  const member = await arrive("bruno");
  const { page } = member;
  await belongToTwoTeams(owner, member);

  const saving = await holdNext(page, "**/organization/update");
  await page.getByRole("radio", { name: "Conservar los commits" }).check();
  await page.getByRole("button", { name: "Guardar política" }).click();
  await switcher(page).selectOption("Equipo A");
  await expect(page.getByText(owner.email)).toBeVisible();
  await saving.release();
  await expect(page.getByText("Política guardada")).toBeHidden();

  await switcher(page).selectOption("Equipo B");
  await expect(page.getByRole("radio", { name: "Conservar los commits" })).toBeChecked();
  // The team is read again after an invitation. That answer also arrives late.
  await page.getByLabel("Correo").fill("carla@example.com");
  const reading = await holdNext(page, teamRequest);
  await page.getByRole("button", { name: "Invitar" }).click();
  await reading.arrived;
  await switcher(page).selectOption("Equipo A");
  await expect(page.getByText(owner.email)).toBeVisible();
  await reading.release();
  await expect(page.getByText("Enviamos la invitación")).toBeHidden();
  await expect(page.getByText("carla@example.com")).toBeHidden();
});

test("the session remembers the last team after changing quickly", async ({ arrive }) => {
  const owner = await arrive("ana");
  const member = await arrive("bruno");
  const { page } = member;
  await belongToTwoTeams(owner, member);
  const first = await holdNext(page, "**/organization/set-active");
  await switcher(page).selectOption("Equipo A");
  await first.arrived;
  await switcher(page).selectOption("Equipo B");
  const last = page.waitForResponse("**/organization/set-active");
  await switcher(page).selectOption("Equipo A");
  await first.release();
  await last;
  await expect(page.getByText(owner.email)).toBeVisible();
  await page.reload();
  await expect(heading(page, "Equipo A")).toBeVisible();
});

test("only a change of team tells the session", async ({ arrive }) => {
  const owner = await arrive("ana");
  const member = await arrive("bruno");
  const { page } = member;
  const selections = countRequests(page, "/api/auth/organization/set-active");
  await belongToTwoTeams(owner, member);
  expect(selections()).toBe(0);
  await switcher(page).selectOption("Equipo A");
  await expect(page.getByText(owner.email)).toBeVisible();
  await expect.poll(selections).toBe(1);
});

test("a new session with several teams asks which one to open", async ({ arrive }) => {
  const owner = await arrive("ana");
  const member = await arrive("bruno");
  const { page } = member;
  await belongToTwoTeams(owner, member);
  await signIn(member);
  await page.goto("/team");
  await expect(heading(page, "Elegí un equipo")).toBeVisible();
  await page.getByRole("button", { name: "Equipo A" }).click();
  await expect(heading(page, "Equipo A")).toBeFocused();
  await expect(page.getByText(owner.email)).toBeVisible();
});

test("a team that does not open can be opened again", async ({ arrive }) => {
  const owner = await arrive("ana");
  const member = await arrive("bruno");
  const { page } = member;
  await belongToTwoTeams(owner, member);
  await failNext(page, teamRequest, 503, "temporarily_unavailable");
  await switcher(page).selectOption("Equipo A");
  await expect(page.getByText("Algo salió mal. Probá de nuevo.")).toBeVisible();
  await page.getByRole("button", { name: "Reintentar" }).click();
  await expect(heading(page, "Equipo A")).toBeFocused();
  await expect(page.getByText(owner.email)).toBeVisible();

  await expireSession(member);
  await switcher(page).selectOption("Equipo B");
  await expect(heading(page, "Tu sesión venció")).toBeFocused();
});

test("a removal with the page open returns to the list without the team", async ({ arrive }) => {
  const owner = await arrive("ana");
  const member = await arrive("bruno");
  const { page } = member;
  const teamId = await belongToTwoTeams(owner, member);
  await removeMember(owner, member, teamId);
  await switcher(page).selectOption("Equipo A");
  await expect(heading(page, "Elegí un equipo")).toBeFocused();
  await expect(page.getByText("Ya no formás parte de ese equipo.")).toBeVisible();
  const content = await page.content();
  expect(content).not.toContain("Equipo A");
  expect(content).not.toContain(owner.email);

  await page.getByRole("button", { name: "Equipo B" }).click();
  await expect(page.getByRole("heading", { name: "Invitaciones" })).toBeVisible();
  await expect(page.getByText("Ya no formás parte de ese equipo.")).toBeHidden();
});

test("a removal from the only team returns to creating one", async ({ arrive }) => {
  const owner = await arrive("ana");
  const member = await arrive("bruno");
  const { page } = member;
  await signIn(owner);
  await signIn(member);
  const teamId = await createTeam(owner, "Equipo A");
  await join(owner, member, teamId);
  // The page of the member was open before the removal. Its request arrives after it.
  const opening = await holdNext(page, teamRequest);
  await page.goto("/team");
  await opening.arrived;
  await removeMember(owner, member, teamId);
  await opening.release();
  await expect(heading(page, "Creá tu equipo")).toBeFocused();
  await expect(page.getByText("Ya no formás parte de ese equipo.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Volver" })).toBeHidden();
});

test("losing the permission during a change asks to open the team again", async ({ arrive }) => {
  const owner = await arrive("ana");
  const member = await arrive("bruno");
  const { page } = member;
  await belongToTwoTeams(owner, member);
  const save = page.getByRole("button", { name: "Guardar política" });
  await failNext(page, "**/organization/update", 403, "forbidden");
  await save.click();
  await expect(heading(page, "Elegí un equipo")).toBeFocused();
  await expect(page.getByText("Cambió tu acceso a ese equipo.")).toBeVisible();

  await page.getByRole("button", { name: "Equipo B" }).click();
  await expect(save).toBeVisible();
  await failNext(page, "**/organization/update", 403, "forbidden");
  await failNext(page, listRequest, 503, "temporarily_unavailable");
  await save.click();
  await expect(heading(page, "No pudimos abrir esta página")).toBeFocused();
  await page.getByRole("button", { name: "Reintentar" }).click();
  await expect(heading(page, "Equipo B")).toBeVisible();
});

test("a session that expires during a change clears the data of the team", async ({ arrive }) => {
  const owner = await arrive("ana");
  const { page } = owner;
  await signIn(owner);
  await createTeam(owner, "Equipo A");
  await page.goto("/team");
  const save = page.getByRole("button", { name: "Guardar política" });
  await expect(save).toBeVisible();
  await expireSession(owner);
  await save.click();
  await expect(heading(page, "Tu sesión venció")).toBeFocused();
  const content = await page.content();
  expect(content).not.toContain(owner.email);
  expect(content).not.toContain("Equipo A");
  await page.getByRole("link", { name: "Entrar" }).click();
  await expect(page).toHaveURL("/sign-in");
});

test("creating another team can be cancelled", async ({ arrive }) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  await createTeam(person, "Equipo A");
  await page.goto("/team");
  await expect(switcher(page)).toBeHidden();
  await page.getByRole("button", { name: "Crear otro equipo" }).click();
  await expect(heading(page, "Creá tu equipo")).toBeFocused();
  await page.getByRole("button", { name: "Volver" }).click();
  await expect(heading(page, "Equipo A")).toBeFocused();

  await page.getByRole("button", { name: "Crear otro equipo" }).click();
  await page.getByLabel("Nombre del equipo").fill("Equipo B");
  await disconnectNext(page, listRequest);
  await page.getByRole("button", { name: "Crear equipo" }).click();
  await expect(heading(page, "No pudimos abrir esta página")).toBeFocused();
  await page.getByRole("button", { name: "Reintentar" }).click();
  await expect(heading(page, "Equipo B")).toBeVisible();
  await expect(switcher(page)).toHaveValue(/.+/);
});

test("the page recovers when it opens without an answer", async ({ arrive }) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  await createTeam(person, "Equipo A");
  const retry = page.getByRole("button", { name: "Reintentar" });

  await disconnectNext(page, "**/api/auth/get-session");
  await page.goto("/team");
  await expect(page.getByText("Revisá tu conexión")).toBeVisible();
  // Something in front of the Worker can answer with a page of its own.
  await page.route(
    listRequest,
    (route) => route.fulfill({ status: 502, contentType: "text/html", body: "<h1>502</h1>" }),
    { times: 1 },
  );
  await retry.click();
  await expect(page.getByText("Algo salió mal. Probá de nuevo.")).toBeVisible();
  await retry.click();
  await expect(heading(page, "Equipo A")).toBeVisible();
});

test("a closed session leaves nothing to go back to", async ({ arrive }) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  await createTeam(person, "Equipo A");
  await page.goto("/team");
  await expect(heading(page, "Equipo A")).toBeVisible();
  // The browser can restore a page as it was. Playwright turns that off, so announce it.
  const reloaded = page.waitForEvent("load");
  await page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
  );
  await reloaded;
  await expect(heading(page, "Equipo A")).toBeVisible();

  await page.getByRole("button", { name: "Cerrar sesión" }).click();
  await expect(page).toHaveURL("/sign-in");
  await page.goBack();
  await expect(page).toHaveURL("/sign-in");
  expect(await page.content()).not.toContain("Equipo A");
});
