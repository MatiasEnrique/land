import type { Page } from "@playwright/test";
import { countRequests, disconnectNext, holdNext } from "./network";
import { connect, createTeam, expect, expireSession, invite, join, signIn, test } from "./people";
import type { Person } from "./people";
import { heading } from "./views";

const sessionRequest = "**/api/auth/get-session";

/** The address that each page shows as the one that signed in. */
const account = (page: Page) => page.locator("[data-account-email]:visible");
const save = (page: Page) => page.getByRole("button", { name: "Guardar política" });

/** Another tab of the browser signs in with the address of someone else. */
const changeAccount = (browser: Person, other: Person) => signIn({ ...other, page: browser.page });

/** The browser announces that the person came back. Playwright keeps every page in front. */
const comeBack = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("focus")));

test("every page shows the new account when the person comes back", async ({
  arrive,
  mcpClient,
}) => {
  const ana = await arrive("ana");
  const bruno = await arrive("bruno");
  const { page } = ana;
  await signIn(ana);
  await createTeam(ana, "Plataforma");
  await signIn(bruno);
  const invitation = await invite(bruno, ana, await createTeam(bruno, "Soporte"));
  for (const address of [
    "/team",
    "/connect",
    invitation,
    await mcpClient.startAuthorization("Codex CLI"),
  ]) {
    await signIn(ana);
    await page.goto(address);
    await expect(account(page)).toHaveText(ana.email);
    await changeAccount(ana, bruno);
    await comeBack(page);
    await expect(account(page)).toHaveText(bruno.email);
  }
});

test("coming back with the same account changes nothing", async ({ arrive }) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  await createTeam(person, "Plataforma");
  await page.goto("/team");
  await page.getByLabel("Correo").fill("bruno@example.com");
  const answer = page.waitForResponse(sessionRequest);
  // The browser announces both events, and the page asks once.
  const requests = countRequests(page, "/api/auth/get-session");
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await (await answer).finished();
  await disconnectNext(page, sessionRequest);
  await comeBack(page);
  await save(page).click();
  await expect(page.getByText("Política guardada")).toBeVisible();
  await expect(page.getByLabel("Correo")).toHaveValue("bruno@example.com");
  expect(requests()).toBe(2);
});

test("nothing starts until the account is confirmed", async ({ arrive }) => {
  const ana = await arrive("ana");
  const bruno = await arrive("bruno");
  const { page } = ana;
  await signIn(ana);
  await signIn(bruno);
  await join(ana, bruno, await createTeam(ana, "Plataforma"));
  await page.goto("/team");
  await expect(save(page)).toBeVisible();
  await changeAccount(ana, bruno);
  const changes = countRequests(page, "/api/auth/organization/update");
  const session = await holdNext(page, sessionRequest);
  await comeBack(page);
  await session.arrived;
  await save(page).click();
  await expect(page.getByRole("button", { name: "Guardando…" })).toBeDisabled();
  const reloaded = page.waitForEvent("load");
  void session.release().catch(() => undefined);
  await reloaded;
  await expect(page.getByText("Solo la administración del equipo")).toBeVisible();
  expect(changes()).toBe(0);
});

test("a session closed in another tab closes this one", async ({ arrive }) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  await createTeam(person, "Plataforma");
  await page.goto("/connect");
  await expect(heading(page, "Conectá tu cliente MCP")).toBeVisible();
  await expireSession(person);
  await comeBack(page);
  await expect(page).toHaveURL("/sign-in?next=connect");
});

test("the consent shows the new account before authorizing", async ({ arrive, mcpClient }) => {
  const ana = await arrive("ana");
  const bruno = await arrive("bruno");
  const { page } = ana;
  await signIn(ana);
  await createTeam(ana, "Plataforma");
  await page.goto(await mcpClient.startAuthorization("Codex CLI"));
  await expect(page.getByText(`Entraste como ${ana.email}.`)).toBeVisible();
  await changeAccount(ana, bruno);
  await createTeam(ana, "Soporte");
  const authorize = page.getByRole("button", { name: "Autorizar" });
  await authorize.click();
  await expect(page.getByText("Entraste con otra cuenta en este navegador.")).toBeVisible();
  await expect(heading(page, "Autorizá la conexión")).toBeFocused();
  await expect(page.getByText(`Entraste como ${bruno.email}.`)).toBeVisible();
  await expect(page.getByText("Plataforma")).toHaveCount(0);
  await expect(page.getByText("Soporte")).toBeVisible();
  await authorize.click();
  await expect(page.getByText("Client connected")).toBeVisible();
});

test("a connection of another account is not announced as ended", async ({ arrive, mcpClient }) => {
  const ana = await arrive("ana");
  const bruno = await arrive("bruno");
  const { page } = ana;
  await signIn(ana);
  const teamId = await createTeam(ana, "Plataforma");
  await connect(ana, mcpClient, { teamId, clientName: "Codex CLI" });
  await page.goto("/connect");
  const disconnect = page.getByRole("button", { name: /^Desconectar Codex CLI/ });
  await expect(disconnect).toBeVisible();
  await changeAccount(ana, bruno);
  await disconnect.click();
  await page.getByRole("dialog").getByRole("button", { name: "Desconectar" }).click();
  await expect(page.getByText(bruno.email)).toBeVisible();
  await expect(page.getByText("Todavía no conectaste ningún cliente.")).toBeVisible();
  await expect(page.getByText("Desconectaste")).toBeHidden();
  await signIn(ana);
  await page.reload();
  await expect(disconnect).toBeVisible();
});

test("a team or an invitation of another account reloads the page", async ({ arrive }) => {
  const ana = await arrive("ana");
  const bruno = await arrive("bruno");
  const { page } = ana;
  await signIn(ana);
  await signIn(bruno);
  await createTeam(ana, "Plataforma");
  await page.goto("/team");
  await expect(save(page)).toBeVisible();
  await changeAccount(ana, bruno);
  await save(page).click();
  await expect(heading(page, "Creá tu equipo")).toBeVisible();
  await expect(page.getByText(bruno.email)).toBeVisible();

  await signIn(ana);
  await page.goto(await invite(bruno, ana, await createTeam(bruno, "Soporte")));
  await expect(heading(page, "Te invitaron a Soporte")).toBeVisible();
  await changeAccount(ana, bruno);
  await page.getByRole("button", { name: "Aceptar" }).click();
  await expect(heading(page, "Esta invitación no está disponible")).toBeVisible();
  await expect(page.getByText(`Entraste como ${bruno.email}.`)).toBeVisible();
});

test("no data appears before the session is confirmed", async ({ arrive, mcpClient }) => {
  const ana = await arrive("ana");
  const bruno = await arrive("bruno");
  const { page } = ana;
  await signIn(ana);
  await signIn(bruno);
  const teamId = await createTeam(ana, "Plataforma");
  await connect(ana, mcpClient, { teamId, clientName: "Codex CLI" });
  const invitation = await invite(bruno, ana, await createTeam(bruno, "Soporte"));
  for (const [address, data] of [
    ["/team", "**/api/auth/organization/list"],
    ["/connect", "**/api/connections"],
    [invitation, "**/api/invitation"],
    [await mcpClient.startAuthorization("Claude Code"), "**/api/authorization?*"],
  ] as const) {
    const session = await holdNext(page, sessionRequest);
    const answer = page.waitForResponse(data);
    await page.goto(address);
    await (await answer).finished();
    await expect(page.getByText("Cargando…")).toBeVisible();
    expect(await page.content()).not.toMatch(/Plataforma|Soporte|Codex CLI del|ana-|bruno-/);
    await session.release();
    await expect(page.getByText(ana.email).first()).toBeVisible();
  }
});
