import type { Page } from "@playwright/test";
import { origin } from "./environment";
import { tabTo } from "./keyboard";
import { disconnectNext, failNext, holdNext } from "./network";
import { connect, createTeam, expect, expireSession, signIn, test } from "./people";
import { heading } from "./views";

const listRequest = "**/api/connections";
const oneRequest = "**/api/connections/*";
const url = `${origin}/mcp`;

const copyUrl = (page: Page) => page.getByRole("button", { name: "Copiar la URL del MCP" });
const connections = (page: Page) => page.getByRole("button", { name: /^Desconectar/ });
const confirm = (page: Page) =>
  page.getByRole("dialog").getByRole("button", { name: "Desconectar" });
const readClipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

test("every team copies the same address, without a secret", async ({ arrive }) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  await createTeam(person, "Plataforma");
  await page.clock.install();
  await page.goto("/team");
  await page.getByRole("link", { name: "Conectar" }).click();
  await expect(heading(page, "Conectá tu cliente MCP")).toBeVisible();
  await expect(page.getByText(url, { exact: true })).toBeVisible();
  await tabTo(page, copyUrl(page));
  await page.keyboard.press("Enter");
  await expect(copyUrl(page)).toHaveText("Copiado");
  await expect(page.getByText("Copiado al portapapeles.")).toBeAttached();
  expect(await readClipboard(page)).toBe(url);
  await page.clock.fastForward(2500);
  await expect(copyUrl(page)).toHaveText("Copiar");

  await page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error("blocked"));
  });
  await copyUrl(page).click();
  await expect(copyUrl(page)).toHaveText("Seleccionado");
  expect(await page.evaluate(() => String(getSelection()))).toBe(url);
});

test("the instructions follow the client that the person chooses", async ({ arrive }) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  await page.goto("/connect");
  const tab = (name: string) => page.getByRole("tab", { name });
  const command = page.getByRole("tabpanel").locator("code").first();
  await tabTo(page, tab("Claude Code"));
  await expect(command).toHaveText(`claude mcp add --transport http land ${url}`);
  for (const [key, name] of [
    ["ArrowRight", "Codex CLI"],
    ["ArrowRight", "Antigravity"],
    ["ArrowRight", "Claude Code"],
    ["ArrowLeft", "Antigravity"],
    ["ArrowDown", "Antigravity"],
    ["ArrowLeft", "Codex CLI"],
  ] as const) {
    await page.keyboard.press(key);
    await expect(tab(name)).toBeFocused();
    await expect(page.getByRole("tab", { selected: true })).toHaveText(name);
    await expect(page.getByRole("tabpanel")).toHaveAccessibleName(name);
  }
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect.poll(() => readClipboard(page)).toBe(`codex mcp add land --url ${url}`);
  await tab("Antigravity").click();
  await expect(command).toHaveText(`agy mcp add land ${url}`);
  await expect(page.getByText(`"serverUrl": "${url}"`)).toBeVisible();
});

test("each connection keeps its team and ends by itself", async ({ arrive, mcpClient }) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  const teamA = await createTeam(person, "Plataforma");
  await connect(person, mcpClient, { teamId: teamA, clientName: "Claude Code" });
  // The web changes to another team. The connection stays in the one that it was authorized for.
  const teamB = await createTeam(person, "Soporte");
  await connect(person, mcpClient, { teamId: teamB, clientName: "Codex CLI" });
  await page.goto("/connect");
  await expect(connections(page)).toHaveCount(2);
  const claude = page.getByRole("button", {
    name: "Desconectar Claude Code del equipo Plataforma",
  });
  const codex = page.getByRole("button", { name: "Desconectar Codex CLI del equipo Soporte" });
  await expect(claude).toBeVisible();

  await codex.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog").getByRole("button", { name: "Cancelar" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(codex).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(confirm(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Desconectaste Codex CLI del equipo Soporte.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Tus conexiones" })).toBeFocused();
  await expect(codex).toHaveCount(0);
  await expect(claude).toBeVisible();
});

test("a connection can be ended from two tabs", async ({ arrive, mcpClient }) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  const teamId = await createTeam(person, "Plataforma");
  await connect(person, mcpClient, { teamId, clientName: "Codex CLI" });
  const other = await page.context().newPage();
  await Promise.all([page.goto("/connect"), other.goto("/connect")]);
  await expect(connections(other)).toHaveCount(1);
  for (const tab of [page, other]) {
    await connections(tab).click();
    await confirm(tab).click();
    await expect(tab.getByText("Desconectaste Codex CLI")).toBeVisible();
    await expect(tab.getByText("Todavía no conectaste ningún cliente.")).toBeVisible();
  }
});

test("an old list of connections does not replace a newer one", async ({ arrive, mcpClient }) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  const teamId = await createTeam(person, "Plataforma");
  await connect(person, mcpClient, { teamId, clientName: "Claude Code" });
  await connect(person, mcpClient, { teamId, clientName: "Codex CLI" });
  await page.goto("/connect");
  await expect(connections(page)).toHaveCount(2);
  const oldList = await holdNext(page, listRequest, { answered: true });
  await page.getByRole("button", { name: /^Desconectar Claude Code/ }).click();
  await confirm(page).click();
  await oldList.arrived;
  await page.getByRole("button", { name: /^Desconectar Codex CLI/ }).click();
  await confirm(page).click();
  await expect(page.getByText("Todavía no conectaste ningún cliente.")).toBeVisible();
  await oldList.release();
  await expect(page.getByText("Desconectaste Claude Code")).toBeVisible();
  await expect(connections(page)).toHaveCount(0);
});

test("a dialog that opens again answers for itself", async ({ arrive, mcpClient }) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  const teamId = await createTeam(person, "Plataforma");
  await connect(person, mcpClient, { teamId, clientName: "Codex CLI" });
  await page.goto("/connect");
  // Both clicks happen before the browser announces that the first dialog was closed.
  await connections(page).evaluate((button: HTMLButtonElement) => {
    button.click();
    document.querySelector("dialog")?.close("cancel");
    button.click();
    return new Promise(requestAnimationFrame);
  });
  await confirm(page).click();
  await expect(page.getByText("Desconectaste Codex CLI")).toBeVisible();
});

test("the address works while the connections cannot be read", async ({ arrive, mcpClient }) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  const teamId = await createTeam(person, "Plataforma");
  await connect(person, mcpClient, { teamId, clientName: "Codex CLI" });
  const retry = page.getByRole("button", { name: "Reintentar" });

  await failNext(page, listRequest, 503, "temporarily_unavailable");
  await page.goto("/connect");
  await expect(page.getByText("Algo salió mal. Probá de nuevo.")).toBeVisible();
  await expect(page.getByText("Todavía no conectaste ningún cliente.")).toBeHidden();
  await copyUrl(page).click();
  await expect(copyUrl(page)).toHaveText("Copiado");

  // The answer is cut before its end.
  await page.route(
    listRequest,
    (route) => route.fulfill({ contentType: "application/json", body: '{"items":[' }),
    { times: 1 },
  );
  await retry.click();
  await expect(page.getByText("No pudimos comunicarnos con Land.")).toBeVisible();
  await retry.click();
  await expect(connections(page)).toHaveCount(1);
  await expect(retry).toBeHidden();
});

test("a disconnection that fails can be repeated", async ({ arrive, mcpClient }) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  const teamId = await createTeam(person, "Plataforma");
  await connect(person, mcpClient, { teamId, clientName: "Claude Code" });
  await connect(person, mcpClient, { teamId, clientName: "Codex CLI" });
  await page.goto("/connect");
  const claude = page.getByRole("button", { name: /^Desconectar Claude Code/ });
  await disconnectNext(page, oneRequest);
  await claude.click();
  await confirm(page).click();
  await expect(page.getByText("No pudimos comunicarnos con Land.")).toBeVisible();
  await expect(claude).toBeFocused();
  await failNext(page, oneRequest, 403, "forbidden");
  await claude.click();
  await confirm(page).click();
  await expect(page.getByText("No tenés permiso para hacer esto.")).toBeVisible();
  // Something between the browser and the Worker answers without the format of Land.
  await page.route(oneRequest, (route) => route.fulfill({ status: 502, body: "Bad Gateway" }), {
    times: 1,
  });
  await claude.click();
  await confirm(page).click();
  await expect(page.getByText("Algo salió mal. Probá de nuevo.")).toBeVisible();

  // It ends, but the list that follows cannot be read.
  await failNext(page, listRequest, 503, "temporarily_unavailable");
  await claude.click();
  await confirm(page).click();
  await expect(page.getByText("Algo salió mal. Probá de nuevo.")).toBeVisible();
  await page.getByRole("button", { name: "Reintentar" }).click();
  await expect(connections(page)).toHaveCount(1);

  await expireSession(person);
  await connections(page).click();
  await confirm(page).click();
  await expect(heading(page, "Tu sesión venció")).toBeFocused();
  const content = await page.content();
  expect(content).not.toContain(person.email);
  expect(content).not.toContain("Plataforma");
  await page.getByRole("link", { name: "Entrar" }).click();
  await expect(page).toHaveURL("/sign-in?next=connect");
});
