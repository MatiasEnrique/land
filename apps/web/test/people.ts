import { randomUUID } from "node:crypto";
import { test as base, expect } from "@playwright/test";
import type { APIResponse, Page } from "@playwright/test";
import { origin } from "./environment";
import { openMailbox } from "./mailbox";
import type { Mailbox } from "./mailbox";
import { randomAddress, startMcpClient } from "./mcp-client";
import type { McpClient } from "./mcp-client";
import { heading } from "./views";
import { watch } from "./watch";

/** Someone with an address of their own and a browser where nobody signed in yet. */
export interface Person {
  email: string;
  mailbox: Mailbox;
  page: Page;
}

export const test = base.extend<{
  arrive: (name: string) => Promise<Person>;
  mcpClient: McpClient;
}>({
  arrive: async ({ browser }, provide) => {
    const visits: Array<() => Promise<void>> = [];
    await provide(async (name) => {
      const context = await browser.newContext({
        extraHTTPHeaders: { "CF-Connecting-IP": randomAddress() },
      });
      const readProblems = await watch(context);
      visits.push(async () => {
        const problems = await readProblems();
        await context.close();
        expect(problems, `pages of ${name}`).toEqual([]);
      });
      const email = `${name}-${randomUUID().slice(0, 8)}@example.com`;
      return { email, mailbox: openMailbox(email), page: await context.newPage() };
    });
    for (const leave of visits) {
      await leave();
    }
  },

  // oxlint-disable-next-line no-empty-pattern -- Playwright reads the dependencies from here.
  mcpClient: async ({}, provide) => {
    const client = await startMcpClient();
    await provide(client);
    client.stop();
  },
});

export { expect };

/**
 * The functions below use the API with the session of a browser. They prepare what a test needs
 * and is not its subject.
 */
async function post<T>(person: Person, path: string, data: object) {
  const response = await person.page.request.post(path, {
    data,
    headers: { Origin: origin },
  });
  return readJson<T>(response);
}

async function get<T>(person: Person, path: string) {
  return readJson<T>(await person.page.request.get(path));
}

/** The caller names the shape that the contract gives to a successful answer. */
async function readJson<T>(response: APIResponse) {
  expect(response.status(), response.url()).toBe(200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- See above.
  return (await response.json()) as T;
}

/** Fills the form of the sign-in page and waits for the confirmation. */
export async function askForLink(page: Page, email: string) {
  await page.getByLabel("Correo").fill(email);
  await page.getByRole("button", { name: "Enviar enlace" }).click();
  await expect(heading(page, "Revisá tu correo")).toBeFocused();
}

export async function signIn(person: Person) {
  await post(person, "/api/auth/sign-in/magic-link", { email: person.email });
  await person.page.request.get(await person.mailbox.nextSignInLink(), { maxRedirects: 0 });
}

/** Ends the session without the page noticing, as if it had expired. */
export async function expireSession(person: Person) {
  await post(person, "/api/auth/sign-out", {});
}

/** Returns the ID of the team. It becomes the team that the session remembers. */
export async function createTeam(person: Person, name: string) {
  const { id } = await post<{ id: string }>(person, "/api/auth/organization/create", { name });
  return id;
}

/** Returns the address that the guest receives by mail. */
export async function invite(owner: Person, guest: Person, teamId: string) {
  await post(owner, "/api/auth/organization/invite-member", {
    email: guest.email,
    organizationId: teamId,
  });
  return guest.mailbox.nextInvitationLink();
}

export async function join(owner: Person, guest: Person, teamId: string) {
  const invitationId = (await invite(owner, guest, teamId)).split("/").at(-1);
  await post(guest, "/api/auth/organization/accept-invitation", { invitationId });
}

export async function removeMember(owner: Person, member: Person, teamId: string) {
  const team = await get<{ members: Array<{ id: string; user: { email: string } }> }>(
    owner,
    `/api/auth/organization/get-full-organization?organizationId=${teamId}`,
  );
  await post(owner, "/api/auth/organization/remove-member", {
    memberIdOrEmail: team.members.find(({ user }) => user.email === member.email)?.id,
    organizationId: teamId,
  });
}

/** Authorizes a client for a team and leaves it connected. */
export async function connect(
  person: Person,
  mcpClient: McpClient,
  { teamId, clientName }: { teamId: string; clientName: string },
) {
  const { request } = person.page;
  const consent = await request.get(await mcpClient.startAuthorization(clientName));
  const session = await get<{ user: { id: string } }>(person, "/api/auth/get-session");
  const { url } = await post<{ url: string }>(person, "/api/authorization", {
    oauth_query: new URL(consent.url()).search.slice(1),
    accept: true,
    team_id: teamId,
    user_id: session.user.id,
  });
  expect(await (await request.get(url)).text()).toBe("Client connected");
}
