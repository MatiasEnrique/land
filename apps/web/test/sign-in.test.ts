import { tabTo } from "./keyboard";
import { countRequests, disconnectNext, failNext, holdNext } from "./network";
import { askForLink, expect, expireSession, signIn, test } from "./people";
import { heading } from "./views";

const signInRequest = "**/api/auth/sign-in/magic-link";

test("a page of the account asks who you are and remembers where you were going", async ({
  arrive,
}) => {
  const { page } = await arrive("ana");
  for (const [path, signInPath, purpose] of [
    ["/team", "/sign-in", "Si es tu primera vez"],
    ["/invite", "/sign-in?next=invite", "Usá el correo que recibió la invitación"],
    ["/connect", "/sign-in?next=connect", "Después elegís el equipo"],
  ] as const) {
    await page.goto(path);
    await expect(page).toHaveURL(signInPath);
    await expect(page.locator("[data-purpose]:visible")).toHaveCount(1);
    await expect(page.getByText(purpose)).toBeVisible();
  }
});

test("a wrong address is explained next to its field", async ({ arrive }) => {
  const { page } = await arrive("ana");
  const email = page.getByLabel("Correo");
  await page.goto("/sign-in");
  await expect(page.getByRole("button", { name: "Enviar enlace" })).toBeEnabled();
  await tabTo(page, email);
  await page.keyboard.type("no-es-un-correo");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Escribí un correo válido")).toBeVisible();
  await expect(email).toBeFocused();
  await expect(email).toHaveAttribute("aria-invalid", "true");

  // The browser accepts an address without a domain. The Worker does not.
  await email.fill("ana@equipo");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Revisá los datos y probá de nuevo.")).toBeVisible();
  await expect(email).toBeFocused();
  await expect(email).not.toHaveAttribute("aria-invalid");
});

test("the limit of links says how long to wait", async ({ arrive }) => {
  const person = await arrive("ana");
  const { page, email } = person;
  await page.goto("/sign-in");
  await askForLink(page, email);
  const resend = page.getByRole("button", { name: "Enviar otro enlace" });
  for (let sent = 1; sent < 5; sent += 1) {
    await resend.click();
    await person.mailbox.nextSignInLink();
    await expect(resend).toBeEnabled();
  }
  await resend.click();
  await expect(page.getByText("Hubo demasiados intentos. Esperá 15 minutos")).toBeVisible();
  await expect(resend).toBeFocused();

  await failNext(page, signInRequest, 429, "rate_limited", { "Retry-After": "40" });
  await resend.click();
  await expect(page.getByText("Esperá un minuto")).toBeVisible();
});

test("the form cannot be sent until the page is ready", async ({ arrive }) => {
  const { page, email } = await arrive("ana");
  const script = Promise.withResolvers<void>();
  await page.route("**/_astro/*.js", async (route) => {
    await script.promise;
    await route.continue();
  });
  await page.goto("/sign-in", { waitUntil: "commit" });
  await page.getByLabel("Correo").fill(email);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Enviar enlace" })).toBeDisabled();
  script.resolve();
  await askForLink(page, await page.getByLabel("Correo").inputValue());
});

test("without a connection the address stays and can be sent again", async ({ arrive }) => {
  const { page, email } = await arrive("ana");
  await page.goto("/sign-in");
  await disconnectNext(page, signInRequest);
  await page.getByLabel("Correo").fill(email);
  await page.getByRole("button", { name: "Enviar enlace" }).click();
  await expect(page.getByText("Revisá tu conexión")).toBeVisible();
  await askForLink(page, await page.getByLabel("Correo").inputValue());
});

test("pressing again while the link is requested does not send two", async ({ arrive }) => {
  const { page, email } = await arrive("ana");
  await page.goto("/sign-in");
  const requests = countRequests(page, "/api/auth/sign-in/magic-link");
  const request = await holdNext(page, signInRequest);
  await page.getByLabel("Correo").fill(email);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Enviando…" })).toBeDisabled();
  await page.keyboard.press("Enter");
  await request.release();
  await expect(heading(page, "Revisá tu correo")).toBeFocused();
  await expect(page.getByText(`Enviamos un enlace a ${email}`)).toBeVisible();
  expect(requests()).toBe(1);
});

test("the person can ask for another link or change the address", async ({ arrive }) => {
  const { page, email } = await arrive("ana");
  await page.goto("/sign-in");
  await askForLink(page, email);
  const resend = page.getByRole("button", { name: "Enviar otro enlace" });
  await failNext(page, signInRequest, 503, "temporarily_unavailable");
  await resend.click();
  await expect(page.getByText("Algo salió mal. Probá de nuevo.")).toBeVisible();
  await expect(resend).toBeFocused();
  await resend.click();
  await expect(page.getByText("Enviamos otro enlace. Usá el más reciente.")).toBeVisible();
  await expect(resend).toBeFocused();
  await page.getByRole("button", { name: "Usar otro correo" }).click();
  await expect(page.getByLabel("Correo")).toBeFocused();
  await expect(page.getByLabel("Correo")).toHaveValue(email);
});

test("a link opens the team once", async ({ arrive }) => {
  const { page, email, mailbox } = await arrive("ana");
  await page.goto("/sign-in");
  await askForLink(page, email);
  const link = await mailbox.nextSignInLink();
  await page.goto(link);
  await expect(heading(page, "Creá tu equipo")).toBeVisible();
  await expect(page).toHaveURL("/team");

  await page.goto(link);
  await expect(heading(page, "Ese enlace ya no sirve")).toBeFocused();
  await page.getByRole("link", { name: "Continuar" }).click();
  await expect(heading(page, "Creá tu equipo")).toBeVisible();

  await page.getByRole("button", { name: "Cerrar sesión" }).click();
  await expect(page).toHaveURL("/sign-in");
  await page.goto(link);
  await expect(page.getByText("Ese enlace venció o ya se usó. Pedí otro.")).toBeVisible();
});

test("a used link still leads to where the person was going", async ({ arrive }) => {
  const { page, email, mailbox } = await arrive("ana");
  for (const purpose of ["invite", "connect"]) {
    await page.goto(`/sign-in?next=${purpose}`);
    await askForLink(page, email);
    const link = await mailbox.nextSignInLink();
    await page.goto(link);
    await expect(page).toHaveURL(`/${purpose}`);
    await page.goto(link);
    await expect(heading(page, "Ese enlace ya no sirve")).toBeFocused();
    await page.getByRole("link", { name: "Continuar" }).click();
    await expect(page).toHaveURL(`/${purpose}`);
    await page.getByRole("button", { name: /^(Cerrar sesión|Cambiar de cuenta)$/ }).click();
    await expect(page).toHaveURL(`/sign-in?next=${purpose}`);
  }
});

test("an open session continues to where the person was going", async ({ arrive }) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  for (const [signInPath, path] of [
    ["/sign-in", "/team"],
    ["/sign-in?next=invite", "/invite"],
    ["/sign-in?next=connect", "/connect"],
  ] as const) {
    await page.goto(signInPath);
    await expect(page).toHaveURL(path);
  }
});

test("an open session continues a pending authorization", async ({ arrive, mcpClient }) => {
  const person = await arrive("ana");
  const { page } = person;
  await page.goto(await mcpClient.startAuthorization("Codex CLI"));
  await expect(page).toHaveURL(/\/sign-in\?.*sig=/);
  const { search } = new URL(page.url());
  await signIn(person);
  await page.reload();
  await expect(page).toHaveURL(`/connect${search}`);
});

test("a session that cannot be read leaves the form ready", async ({ arrive }) => {
  const person = await arrive("ana");
  const { page, email } = person;
  await disconnectNext(page, "**/api/auth/get-session");
  await page.goto("/sign-in");
  await askForLink(page, email);
});

test("the address of the page cannot choose another site to return to", async ({ arrive }) => {
  const { page, email, mailbox } = await arrive("ana");
  await page.goto("/sign-in?next=https://evil.example/team&returnTo=//evil.example");
  await askForLink(page, email);
  const link = new URL(await mailbox.nextSignInLink());
  expect(link.searchParams.get("callbackURL")).toBe("/team");
  await page.goto(link.href);
  await expect(page).toHaveURL("/team");
});

test("closing the session can be repeated if it fails", async ({ arrive }) => {
  const person = await arrive("ana");
  const { page } = person;
  await signIn(person);
  await page.goto("/team");
  const signOut = page.getByRole("button", { name: "Cerrar sesión" });
  await failNext(page, "**/api/auth/sign-out", 503, "temporarily_unavailable");
  await signOut.click();
  await expect(page.getByText("Algo salió mal. Probá de nuevo.")).toBeVisible();
  await expect(signOut).toBeFocused();
  // The session may have ended in another tab.
  await expireSession(person);
  await signOut.click();
  await expect(page).toHaveURL("/sign-in");
});
