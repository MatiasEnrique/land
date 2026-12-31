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
      "cache-control": "public, max-age=0, must-revalidate, no-transform",
      "content-security-policy":
        "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
      "strict-transport-security": "max-age=31536000",
      "x-content-type-options": "nosniff",
    });
    // Astro removes the line breaks next to a tag, and with them the space between two words.
    expect(await response.text()).not.toMatch(
      /[\p{L},.:]<(?:a|code|strong)\b|<\/(?:a|code|strong)>\p{L}/u,
    );
  });
}

test("only the files whose name changes with their content are kept for a year", async ({
  request,
}) => {
  const page = await (await request.get("/team")).text();
  const files = page.match(/\/_astro\/[^"]+/g) ?? [];
  expect(files).not.toEqual([]);
  for (const file of files) {
    const { "cache-control": cache } = (await request.get(file)).headers();
    expect(cache).toBe("public, max-age=31536000, immutable");
  }
  const { "cache-control": icon } = (await request.get("/land.svg")).headers();
  expect(icon).toBe("public, max-age=86400");
});
