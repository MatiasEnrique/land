import { connect, createTeam, expect, invite, signIn, test } from "./people";

// `watch` rejects any page that scrolls sideways, so this test only has to show them all.
test("long names fit in every page", async ({ arrive, mcpClient }) => {
  const person = await arrive("una-persona-con-muchos-nombres-y-apellidos-largos");
  const guest = await arrive("otra-persona-con-muchos-nombres-y-apellidos-largos");
  const { page } = person;
  const teamName =
    "PlataformaDeIntegracionContinuaYDespliegueDeServiciosInternosDelEquipoDeBackend";
  const clientName = "ClienteConUnNombreExageradamenteLargoSinEspaciosParaRomperLaPagina".repeat(3);
  await signIn(person);
  await signIn(guest);
  const teamId = await createTeam(person, teamName);
  const invitation = await invite(person, guest, teamId);
  await connect(person, mcpClient, { teamId, clientName });

  await page.goto("/team");
  await expect(page.getByText(guest.email)).toBeVisible();
  await guest.page.goto(invitation);
  await expect(guest.page.getByRole("heading", { name: teamName })).toBeVisible();
  await guest.page.goto("/team");
  await expect(guest.page.getByRole("button", { name: "Aceptar invitación" })).toBeVisible();
  await guest.page.getByRole("button", { name: "Aceptar invitación" }).click();
  await expect(guest.page.getByText(person.email)).toBeVisible();

  await page.reload();
  await page.getByRole("button", { name: /^Retirar a/ }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.goto("/connect");
  await page.getByRole("button", { name: /^Desconectar/ }).click();
  await expect(page.getByRole("dialog")).toBeVisible();

  await createTeam(person, "Otro");
  await page.goto("/team");
  await expect(page.getByLabel("Cambiar de equipo")).toBeVisible();
  await signIn(person);
  await page.reload();
  await expect(page.getByRole("button", { name: teamName })).toBeVisible();
  await page.goto(await mcpClient.startAuthorization(clientName));
  await expect(page.getByRole("radio", { name: teamName })).toBeVisible();
});
