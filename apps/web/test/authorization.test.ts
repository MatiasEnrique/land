import type { Page } from "@playwright/test";
import { tabTo } from "./keyboard";
import { countRequests, disconnectNext, failNext } from "./network";
import {
  askForLink,
  createTeam,
  expect,
  expireSession,
  invite,
  join,
  removeMember,
  signIn,
  test,
} from "./people";
import { heading } from "./views";

const decisionRequest = "**/api/authorization";
const listRequest = "**/api/auth/organization/list";

const authorize = (page: Page) => page.getByRole("button", { name: "Autorizar" });
const problem = (page: Page) => heading(page, "No pudimos abrir esta página");

test("a new person signs in, creates a team and connects the client", async ({
  arrive,
  mcpClient,
}) => {
  const person = await arrive("ana");
  const { page } = person;
  await page.goto(await mcpClient.startAuthorization("<img src=x onerror=alert(1)> Claude Code"));
  await expect(page).toHaveURL(/\/sign-in\?.*sig=/);
  await expect(page.getByText("Después elegís el equipo")).toBeVisible();
  const { search } = new URL(page.url());
  const request = page.waitForRequest("**/api/auth/sign-in/magic-link");
  await askForLink(page, person.email);
  // The signature covers every byte of the request.
  expect((await request).postDataJSON()).toMatchObject({ oauth_query: search.slice(1) });

  await page.goto(await person.mailbox.nextSignInLink());
  await expect(heading(page, "Autorizá la conexión")).toBeVisible();
  await expect(page.getByText("<img src=x onerror=alert(1)> Claude Code")).toBeVisible();
  await expect(page.locator("img[src=x]")).toHaveCount(0);
  await expect(page.getByText(mcpClient.redirectUri)).toBeVisible();
  await expect(page.getByText(`Entraste como ${person.email}.`)).toBeVisible();
  // Nothing else of the account is shown before the decision.
  await expect(page.getByRole("navigation")).toBeHidden();
  await expect(page.getByRole("heading", { name: "Tus conexiones" })).toBeHidden();
  await expect(page.getByText("Para conectarlo necesitás un equipo")).toBeVisible();
  await expect(authorize(page)).toBeHidden();

  await tabTo(page, page.getByLabel("Nombre del equipo"));
  await page.keyboard.type("Plataforma");
  await page.keyboard.press("Enter");
  await expect(heading(page, "Autorizá la conexión")).toBeFocused();
  await expect(page.getByText("Plataforma")).toBeVisible();
  await tabTo(page, authorize(page));
  await page.keyboard.press("Enter");
  await expect(page.getByText("Client connected")).toBeVisible();
});

test("with several teams the person must choose one", async ({ arrive, mcpClient }) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  await createTeam(person, "Plataforma");
  await createTeam(person, "Soporte");
  await page.goto(await mcpClient.startAuthorization("Codex CLI"));
  await expect(page.getByRole("radio")).toHaveCount(2);
  await expect(page.getByRole("radio", { checked: true })).toHaveCount(0);
  await authorize(page).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Elegí un equipo para continuar.")).toBeVisible();
  await expect(page.getByRole("radio").first()).toBeFocused();
  await page.getByRole("radio", { name: "Plataforma" }).check();
  await failNext(page, decisionRequest, 429, "rate_limited", { "Retry-After": "30" });
  await authorize(page).click();
  await expect(page.getByText("Hubo demasiados intentos. Esperá un minuto")).toBeVisible();
  await expect(page.getByRole("radio", { name: "Plataforma" })).toBeChecked();
  await authorize(page).click();
  await expect(page.getByText("Client connected")).toBeVisible();

  await page.goto("/connect");
  await expect(
    page.getByRole("button", { name: "Desconectar Codex CLI del equipo Plataforma" }),
  ).toBeVisible();
});

test("cancelling the authorization gives no access", async ({ arrive, mcpClient }) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  await createTeam(person, "Plataforma");
  await page.goto(await mcpClient.startAuthorization("Codex CLI"));
  const cancel = page.getByRole("button", { name: "Cancelar la conexión" });
  await disconnectNext(page, decisionRequest);
  await cancel.click();
  await expect(page.getByText("No pudimos comunicarnos con Land.")).toBeVisible();
  await expect(cancel).toBeFocused();
  await cancel.click();
  await expect(page.getByText("Client rejected: access_denied")).toBeVisible();
  await page.goto("/connect");
  await expect(page.getByText("Todavía no conectaste ningún cliente.")).toBeVisible();
});

test("a double click authorizes a client without a name once", async ({ arrive, mcpClient }) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  await createTeam(person, "Plataforma");
  await page.goto(await mcpClient.startAuthorization());
  await expect(page.getByText("Cliente sin nombre")).toBeVisible();
  const requests = countRequests(page, "/api/authorization");
  await authorize(page).dblclick();
  await expect(page.getByText("Client connected")).toBeVisible();
  expect(requests()).toBe(1);
  await page.goto("/connect");
  await expect(page.getByRole("button", { name: /^Desconectar/ })).toHaveAccessibleName(
    "Desconectar Cliente sin nombre del equipo Plataforma",
  );
});

test("a removal during the authorization asks for another team", async ({ arrive, mcpClient }) => {
  const owner = await arrive("ana");
  const member = await arrive("bruno");
  const { page } = member;
  await signIn(owner);
  await signIn(member);
  const teamA = await createTeam(owner, "Plataforma");
  const teamB = await createTeam(owner, "Soporte");
  await join(owner, member, teamA);
  await join(owner, member, teamB);
  await page.goto(await mcpClient.startAuthorization("Codex CLI"));
  await page.getByRole("radio", { name: "Plataforma" }).check();
  await removeMember(owner, member, teamA);
  // Reading the teams again can fail too. The next attempt reads them once more.
  await failNext(page, listRequest, 503, "temporarily_unavailable");
  await authorize(page).click();
  await expect(page.getByText("Algo salió mal. Probá de nuevo.")).toBeVisible();
  await authorize(page).click();
  await expect(page.getByText("Ya no formás parte de ese equipo.")).toBeVisible();
  await expect(authorize(page)).toBeFocused();
  await expect(page.getByRole("radio")).toHaveCount(0);
  await expect(page.getByText("Plataforma")).toHaveCount(0);
  await expect(page.getByText("Soporte")).toBeVisible();

  await removeMember(owner, member, teamB);
  await authorize(page).click();
  await expect(page.getByText("Para conectarlo necesitás un equipo")).toBeVisible();
  await expect(heading(page, "Autorizá la conexión")).toBeFocused();
  await expect(authorize(page)).toBeHidden();
});

test("changing the account keeps the authorization", async ({ arrive, mcpClient }) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  await createTeam(person, "Plataforma");
  await page.goto(await mcpClient.startAuthorization("Codex CLI"));
  await expect(authorize(page)).toBeVisible();
  const { search } = new URL(page.url());
  await page.getByRole("button", { name: "Cambiar de cuenta" }).click();
  await expect(page).toHaveURL(`/sign-in${search}`);
  await askForLink(page, person.email);
  await page.goto(await person.mailbox.nextSignInLink());
  await authorize(page).click();
  await expect(page.getByText("Client connected")).toBeVisible();
});

test("a session that expires keeps the authorization and the invitation", async ({
  arrive,
  mcpClient,
}) => {
  const owner = await arrive("ana");
  const guest = await arrive("bruno");
  const { page } = guest;
  await signIn(owner);
  await signIn(guest);
  await page.goto(await invite(owner, guest, await createTeam(owner, "Plataforma")));
  await page.goto(await mcpClient.startAuthorization("Claude Code"));
  const accept = page.getByRole("button", { name: "Aceptar invitación" });
  await expect(accept).toBeVisible();
  const { search } = new URL(page.url());

  await expireSession(guest);
  await accept.click();
  await expect(heading(page, "Tu sesión venció")).toBeFocused();
  await page.getByRole("link", { name: "Entrar" }).click();
  await expect(page).toHaveURL(`/sign-in${search}`);
  await signIn(guest);
  await page.reload();
  await accept.click();
  await expect(heading(page, "Autorizá la conexión")).toBeFocused();
  await expect(page.getByText("Plataforma").filter({ visible: true })).toHaveCount(1);

  await expireSession(guest);
  await authorize(page).click();
  await expect(heading(page, "Tu sesión venció")).toBeFocused();
  await signIn(guest);
  await page.reload();
  await authorize(page).click();
  await expect(page.getByText("Client connected")).toBeVisible();
});

test("an authorization that expired asks to start again from the client", async ({
  arrive,
  mcpClient,
}) => {
  const person = await arrive("ana");
  const { page } = person;
  await page.goto(await mcpClient.startAuthorization("Codex CLI"));
  await expect(page).toHaveURL(/\/sign-in\?.*sig=/);
  const expired = new URL(page.url());
  expired.searchParams.set("exp", "1");
  await page.goto(expired.href);
  await page.getByLabel("Correo").fill(person.email);
  await page.getByRole("button", { name: "Enviar enlace" }).click();
  await expect(page.getByText("La solicitud venció. Volvé a iniciar la conexión")).toBeVisible();

  await signIn(person);
  await createTeam(person, "Plataforma");
  await page.reload();
  await expect(heading(page, "Esta solicitud ya no sirve")).toBeVisible();

  await page.goto(await mcpClient.startAuthorization("Codex CLI"));
  await failNext(page, decisionRequest, 400, "authorization_expired");
  await authorize(page).click();
  await expect(heading(page, "Esta solicitud ya no sirve")).toBeFocused();
});

test("an authorization that does not open can be opened again", async ({ arrive, mcpClient }) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  await failNext(page, "**/api/authorization?*", 503, "temporarily_unavailable");
  await page.goto(await mcpClient.startAuthorization("Codex CLI"));
  await expect(problem(page)).toBeFocused();
  await failNext(page, listRequest, 503, "temporarily_unavailable");
  await page.getByRole("button", { name: "Reintentar" }).click();
  await expect(page.getByRole("status")).toBeHidden();
  await expect(problem(page)).toBeFocused();
  await page.getByRole("button", { name: "Reintentar" }).click();

  // The team exists even if the page could not read it, so the form must not be sent again.
  await page.getByLabel("Nombre del equipo").fill("Plataforma");
  await failNext(page, listRequest, 503, "temporarily_unavailable");
  await page.getByRole("button", { name: "Crear equipo" }).click();
  await expect(problem(page)).toBeFocused();
  await page.getByRole("button", { name: "Reintentar" }).click();
  await expect(page.getByText("Plataforma")).toBeVisible();
  await authorize(page).click();
  await expect(page.getByText("Client connected")).toBeVisible();
});

test("the page says how to go on if the client does not replace it", async ({
  arrive,
  mcpClient,
}) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  await createTeam(person, "Plataforma");
  await page.goto(await mcpClient.startAuthorization("Codex CLI"));
  await page.route(`${mcpClient.redirectUri}?*`, (route) => route.fulfill({ status: 204 }));
  await authorize(page).click();
  await expect(heading(page, "Volviendo a tu cliente…")).toBeFocused();
});

test("a failure of the server before the consent only says how to start again", async ({
  arrive,
}) => {
  const { page } = await arrive("ana");
  const requests = countRequests(page, "/api/");
  for (const code of [
    "authorization_expired",
    "invalid_request",
    "invalid_client",
    "server_error",
    "<img src=x onerror=alert(1)>",
  ]) {
    const query = new URLSearchParams({ error: code, error_description: "DETALLE_DEL_PROVEEDOR" });
    await page.goto(`/connect?${query}`);
    await expect(heading(page, "Esta solicitud ya no sirve")).toBeVisible();
    await expect(page.getByText("Volvé a iniciar la conexión desde tu cliente")).toBeVisible();
    const content = await page.evaluate(() => document.documentElement.innerHTML);
    expect(content).not.toContain(code);
    expect(content).not.toContain("DETALLE_DEL_PROVEEDOR");
  }
  expect(requests()).toBe(0);
  await page.getByRole("link", { name: "Ver cómo conectar" }).click();
  await expect(page).toHaveURL("/sign-in?next=connect");
});
