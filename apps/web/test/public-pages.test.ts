import { expect, test } from "./people";

test("the home page leads to the sign-in page", async ({ arrive }) => {
  const { page } = await arrive("visitor");
  await page.goto("/");
  await page.getByRole("link", { name: "Entrar" }).click();
  await expect(page.getByRole("heading", { name: "Entrá con tu correo" })).toBeVisible();
});

for (const path of ["/", "/sign-in", "/team", "/invite", "/connect"]) {
  test(`${path} answers without a redirect and with its security headers`, async ({ request }) => {
    const response = await request.get(path, { maxRedirects: 0 });
    expect(response.status()).toBe(200);
    expect(response.headers()).toMatchObject({
      "content-security-policy":
        "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
      "strict-transport-security": "max-age=31536000",
      "x-content-type-options": "nosniff",
    });
  });
}
