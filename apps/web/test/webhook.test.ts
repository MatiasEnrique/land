import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import type { Page } from "@playwright/test";
import { tabTo } from "./keyboard";
import { failNext, holdNext } from "./network";
import { createTeam, test as base, expect, expireSession, join, signIn } from "./people";
import { heading } from "./views";

interface Receiver {
  /** Where the integrator of a team waits for the calls of Land. */
  url: string;
  host: string;
  calls: Array<string>;
}

const test = base.extend<{ receiver: Receiver }>({
  // oxlint-disable-next-line no-empty-pattern -- Playwright reads the dependencies from here.
  receiver: async ({}, provide) => {
    const calls: Array<string> = [];
    const server = createServer((request, response) => {
      void text(request).then((body) => {
        calls.push(body);
        response.writeHead(request.url === "/secreto" ? 202 : 404).end();
      });
    }).listen(0, "localhost");
    await once(server, "listening");
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- It listens on a port.
    const host = `localhost:${(server.address() as AddressInfo).port}`;
    await provide({ url: `http://${host}/secreto`, host, calls });
    server.close();
  },
});

const notice = (page: Page, name = "Aviso al integrador") => page.getByRole("region", { name });
const address = (page: Page, name?: string) => notice(page, name).getByLabel("Dirección");
const save = (page: Page, name?: string) =>
  notice(page, name).getByRole("button", { name: "Guardar" });
const remove = (page: Page, name?: string) =>
  notice(page, name).getByRole("button", { name: "Quitar" });

test("the owner sets, replaces and removes the address with the keyboard", async ({
  arrive,
  receiver,
}) => {
  const owner = await arrive("ana");
  const { page } = owner;
  await signIn(owner);
  await createTeam(owner, "Plataforma");
  await page.goto("/team");
  await expect(save(page)).toBeEnabled();
  await expect(remove(page)).toBeHidden();

  await tabTo(page, address(page));
  await page.keyboard.type("localhost");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Escribí una dirección que empiece con https://.")).toBeVisible();
  expect(receiver.calls).toEqual([]);

  await address(page).fill(`http://${receiver.host}/otra`);
  await page.keyboard.press("Enter");
  await expect(page.getByText("Esa dirección no aceptó la llamada de prueba")).toBeVisible();
  await expect(address(page)).toHaveValue(`http://${receiver.host}/otra`);
  await expect(address(page)).toBeFocused();
  await expect(remove(page)).toBeHidden();

  await address(page).fill(receiver.url);
  await page.keyboard.press("Enter");
  await expect(
    page.getByText(`Guardada. ${receiver.host} recibió una llamada de prueba.`),
  ).toBeVisible();
  await expect(address(page)).toHaveValue("");
  expect(receiver.calls).toEqual(['{"event":"test"}', '{"event":"test"}']);

  await page.reload();
  await expect(page.getByText(`Land avisa a ${receiver.host}.`)).toBeVisible();
  expect(await page.content()).not.toContain("secreto");

  await tabTo(page, remove(page));
  await page.keyboard.press("Enter");
  await expect(page.getByText("Listo. Land ya no avisa al integrador.")).toBeVisible();
  await expect(remove(page)).toBeHidden();
  await expect(address(page)).toBeFocused();
  await page.reload();
  await expect(save(page)).toBeEnabled();
  await expect(remove(page)).toBeHidden();
});

test("the reviewer has an address of their own", async ({ arrive, receiver }) => {
  const owner = await arrive("ana");
  const { page } = owner;
  const reviewer = "Aviso al revisor";
  await signIn(owner);
  await createTeam(owner, "Plataforma");
  await page.goto("/team");
  await address(page, reviewer).fill(receiver.url);
  await save(page, reviewer).click();
  await expect(notice(page, reviewer)).toContainText(`${receiver.host} recibió una llamada`);
  await page.reload();
  await expect(notice(page, reviewer)).toContainText(`Land avisa a ${receiver.host}.`);
  await expect(save(page)).toBeEnabled();
  await expect(remove(page)).toBeHidden();
  await remove(page, reviewer).click();
  await expect(page.getByText("Listo. Land ya no avisa al revisor.")).toBeVisible();
});

test("a member does not see the address", async ({ arrive, receiver }) => {
  const owner = await arrive("ana");
  const member = await arrive("bruno");
  await signIn(owner);
  await signIn(member);
  const teamId = await createTeam(owner, "Plataforma");
  await join(owner, member, teamId);
  await owner.page.goto("/team");
  await address(owner.page).fill(receiver.url);
  await save(owner.page).click();
  await expect(remove(owner.page)).toBeVisible();

  await member.page.goto("/team");
  await expect(member.page.getByText("Solo la administración del equipo")).toBeVisible();
  await expect(member.page.getByRole("heading", { name: "Aviso al integrador" })).toBeHidden();
  await expect(member.page.getByText(receiver.host)).toHaveCount(0);
});

test("a save and a removal never run at the same time", async ({ arrive, receiver }) => {
  const owner = await arrive("ana");
  const { page } = owner;
  await signIn(owner);
  await createTeam(owner, "Plataforma");
  await page.goto("/team");
  await address(page).fill(receiver.url);
  await save(page).click();
  await expect(remove(page)).toBeVisible();

  await address(page).fill(receiver.url);
  const saving = await holdNext(page, "**/webhooks/merge");
  await save(page).click();
  await saving.arrived;
  await expect(remove(page)).toBeDisabled();
  await saving.release();

  const removal = await holdNext(page, "**/webhooks/merge");
  await remove(page).click();
  await removal.arrived;
  await expect(save(page)).toBeDisabled();
  await removal.release();
  await expect(remove(page)).toBeHidden();
  await expect(save(page)).toBeEnabled();
});

test("a failure is explained and the form still works", async ({ arrive, receiver }) => {
  const owner = await arrive("ana");
  const { page } = owner;
  await signIn(owner);
  await createTeam(owner, "Plataforma");
  await failNext(page, "**/webhooks/merge", 503, "temporarily_unavailable");
  await page.goto("/team");
  await expect(page.getByText("Algo salió mal. Probá de nuevo.")).toBeVisible();

  await address(page).fill(receiver.url);
  await failNext(page, "**/webhooks/merge", 429, "rate_limited", { "Retry-After": "61" });
  await save(page).click();
  await expect(page.getByText("Esperá 2 minutos")).toBeVisible();
  await expect(address(page)).toHaveValue(receiver.url);
  await save(page).click();
  await expect(remove(page)).toBeVisible();

  await failNext(page, "**/webhooks/merge", 503, "temporarily_unavailable");
  await remove(page).click();
  await expect(page.getByText("Algo salió mal. Probá de nuevo.")).toBeVisible();
  await expect(remove(page)).toBeVisible();

  await expireSession(owner);
  await remove(page).click();
  await expect(heading(page, "Tu sesión venció")).toBeFocused();
});
