import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTeamAs, invite, joinAs, openBrowser, readMail, signIn } from "./browser";
import type { Browser } from "./browser";
import { connectTeam, createClient } from "./oauth-client";

interface Team {
  name: string;
  policy: string;
  members: Array<{ id: string; userId: string; role: string; user: { email: string } }>;
  invitations: Array<{ id: string; email: string; status: string }>;
}

const readTeam = (browser: Browser, teamId: string) =>
  browser.get(`/api/auth/organization/get-full-organization?organizationId=${teamId}`);

async function team(browser: Browser, teamId: string) {
  return (await readTeam(browser, teamId)).json<Team>();
}

async function answer(browser: Browser, action: "accept" | "reject", invitationId: string) {
  return browser.post(`/api/auth/organization/${action}-invitation`, { invitationId });
}

function setVerified(email: string, value: number) {
  return env.DB.prepare("update user set email_verified = ? where email = ?")
    .bind(value, email)
    .run();
}

async function expectError(response: Response, status: number, code: string) {
  expect(await response.json()).toEqual({ code });
  expect(response.status).toBe(status);
}

afterEach(() => vi.useRealTimers());

describe("teams", () => {
  it("creates a team with a trimmed name, its own slug and the initial policy", async () => {
    const { browser } = await signIn("crea@land.test");
    const response = await browser.post("/api/auth/organization/create", {
      name: "  Equipo  ",
      slug: "elegido",
      policy: "preserve",
      logo: "https://other.test/logo.png",
    });
    const created = await response.json<{ id: string; slug: string; logo?: string | null }>();
    expect(created).toMatchObject({ name: "Equipo", policy: "squash" });
    expect(created.slug).not.toBe("elegido");
    expect(created.logo ?? null).toBeNull();
    const { members } = await team(browser, created.id);
    expect(members).toMatchObject([{ role: "owner", user: { email: "crea@land.test" } }]);
  });

  it.each([[""], ["   "], ["x".repeat(81)], [7]])("rejects the name %j", async (name) => {
    const { browser } = await signIn("nombre@land.test");
    await expectError(
      await browser.post("/api/auth/organization/create", { name, slug: "auto" }),
      400,
      "invalid_input",
    );
  });

  it("removes the characters that could disguise its name", async () => {
    const { browser } = await signIn("disfraz@land.test");
    const create = (name: string) =>
      browser.post("/api/auth/organization/create", { name, slug: "auto" });
    expect(await (await create(" Equi\u202epo\n\u2028 ñandú 🐦 ")).json()).toMatchObject({
      name: "Equipo ñandú 🐦",
    });
    await expectError(await create("\u202e\n\u200b"), 400, "invalid_input");
  });

  it("allows 50 teams to each user", async () => {
    const { browser } = await signIn("muchos-equipos@land.test");
    const teamId = await createTeamAs(browser, "Equipo");
    await env.DB.batch([
      env.DB.prepare(
        `insert into organization (id, name, slug, created_at, policy)
         select 'limite-' || value, name, 'limite-' || value, created_at, policy
         from (select value from json_each(?)), organization where organization.id = ?`,
      ).bind(JSON.stringify(Array.from({ length: 48 }, (_, index) => index)), teamId),
      env.DB.prepare(
        `insert into member (id, organization_id, user_id, role, created_at)
         select organization.id, organization.id, user_id, role, member.created_at
         from member, organization
         where member.organization_id = ? and organization.id like 'limite-%'`,
      ).bind(teamId),
    ]);
    const create = () =>
      browser.post("/api/auth/organization/create", { name: "Otro", slug: "auto" });
    expect((await create()).status).toBe(200);
    await expectError(await create(), 409, "limit_reached");
  });

  it("needs a session of a verified address", async () => {
    const { browser: unverified } = await signIn("sin-verificar@land.test");
    await setVerified("sin-verificar@land.test", 0);
    await expectError(await unverified.get("/api/connections"), 401, "session_required");
    const browser = openBrowser();
    await expectError(
      await browser.post("/api/auth/organization/create", { name: "Equipo", slug: "auto" }),
      401,
      "session_required",
    );
  });

  it("changes the policy for administrators and shows the stored value", async () => {
    const { browser: owner } = await signIn("politica@land.test");
    const teamId = await createTeamAs(owner, "Equipo");
    const member = await joinAs(owner, teamId, "lee-politica@land.test");
    const change = (browser: Browser, data: object) =>
      browser.post("/api/auth/organization/update", { organizationId: teamId, data });
    expect(await (await change(owner, { policy: "preserve" })).json()).toMatchObject({
      policy: "preserve",
    });
    await expectError(await change(owner, { policy: "rebase" }), 400, "invalid_input");
    await expectError(await change(owner, { name: "Otro" }), 400, "invalid_input");
    await expectError(await change(member, { policy: "squash" }), 403, "forbidden");
    expect(await team(member, teamId)).toMatchObject({ name: "Equipo", policy: "preserve" });
  });
});

describe("invitations", () => {
  it("takes the invited person from the mail to the team", async () => {
    const { browser: owner } = await signIn("invita@land.test");
    const teamId = await createTeamAs(owner, "Equipo");
    const { link, invitationId } = await invite(owner, teamId, "Invitada@land.test");
    const visitor = openBrowser();
    const opened = await visitor.get(link);
    expect(opened.headers.get("Location")).toBe("http://localhost:4321/invite");
    expect(opened.headers.get("Set-Cookie")).toContain("HttpOnly");
    await expectError(await visitor.get("/api/invitation"), 401, "session_required");

    const { location } = await signIn("invitada@land.test", visitor, { callbackURL: "/invite" });
    expect(location).toBe("http://localhost:4321/invite");
    expect(await (await visitor.get("/api/invitation")).json()).toEqual({
      id: invitationId,
      team_name: "Equipo",
      email: "invitada@land.test",
      expires_at: expect.any(String),
    });
    const [first, second] = await Promise.all([
      answer(visitor, "accept", invitationId),
      answer(visitor, "accept", invitationId),
    ]);
    expect([first.status, second.status].toSorted((a, b) => a - b)).toEqual([200, 404]);
    await expectError(await answer(visitor, "accept", invitationId), 404, "invitation_unavailable");
    expect((await team(visitor, teamId)).members).toHaveLength(2);
  });

  it("denies another address, an unverified one and a revoked link", async () => {
    const { browser: owner } = await signIn("niega@land.test");
    const teamId = await createTeamAs(owner, "Equipo");
    const { invitationId, link } = await invite(owner, teamId, "destino@land.test");
    const { browser: other } = await signIn("otra@land.test");
    await other.get(link);
    await expectError(await other.get("/api/invitation"), 404, "invitation_unavailable");
    await expectError(await answer(other, "accept", invitationId), 404, "invitation_unavailable");
    await expectError(await answer(other, "reject", invitationId), 404, "invitation_unavailable");

    const { browser: recipient } = await signIn("destino@land.test");
    await setVerified("destino@land.test", 0);
    await expectError(
      await answer(recipient, "accept", invitationId),
      404,
      "invitation_unavailable",
    );
    await setVerified("destino@land.test", 1);

    const cancel = () => owner.post("/api/auth/organization/cancel-invitation", { invitationId });
    expect((await cancel()).status).toBe(200);
    await expectError(await cancel(), 404, "invitation_unavailable");
    await expectError(
      await answer(recipient, "accept", invitationId),
      404,
      "invitation_unavailable",
    );
    expect((await team(owner, teamId)).members).toHaveLength(1);
  });

  it("replaces an open or expired invitation instead of repeating it", async () => {
    const { browser: owner } = await signIn("repite-invitacion@land.test");
    const teamId = await createTeamAs(owner, "Equipo");
    const first = await invite(owner, teamId, "nueva@land.test");
    const second = await invite(owner, teamId, "nueva@land.test");
    const pending = async () =>
      (await team(owner, teamId)).invitations.filter(({ status }) => status === "pending");
    expect(await pending()).toMatchObject([{ id: second.invitationId }]);
    const { browser } = await signIn("nueva@land.test");
    await expectError(
      await answer(browser, "accept", first.invitationId),
      404,
      "invitation_unavailable",
    );

    await env.DB.prepare("update invitation set expires_at = ? where id = ?")
      .bind(new Date(Date.now() - 1000).toISOString(), second.invitationId)
      .run();
    await expectError(
      await answer(browser, "accept", second.invitationId),
      404,
      "invitation_unavailable",
    );
    const third = await invite(owner, teamId, "nueva@land.test");
    expect((await answer(browser, "accept", third.invitationId)).status).toBe(200);
  });

  it("expires after 48 hours and does not invite a member again", async () => {
    const { browser: owner } = await signIn("vigencia@land.test");
    const teamId = await createTeamAs(owner, "Equipo");
    const { invitationId } = await invite(owner, teamId, "miembro@land.test");
    const { created_at: createdAt, expires_at: expiresAt } = (await env.DB.prepare(
      "select created_at, expires_at from invitation where id = ?",
    )
      .bind(invitationId)
      .first<{ created_at: string; expires_at: string }>()) ?? { created_at: "", expires_at: "" };
    const hours = (Date.parse(expiresAt) - Date.parse(createdAt)) / 3_600_000;
    expect(hours).toBeCloseTo(48, 1);
    const { browser: member } = await signIn("miembro@land.test");
    await answer(member, "accept", invitationId);
    await expectError(
      await owner.post("/api/auth/organization/invite-member", {
        email: "miembro@land.test",
        role: "member",
        organizationId: teamId,
      }),
      409,
      "already_member",
    );
  });

  it("always invites as a member", async () => {
    const { browser: owner } = await signIn("rol@land.test");
    const teamId = await createTeamAs(owner, "Equipo");
    await readMail(() =>
      owner.post("/api/auth/organization/invite-member", {
        email: "admin@land.test",
        role: "owner",
        organizationId: teamId,
      }),
    );
    const role = await env.DB.prepare("select role from invitation where organization_id = ?")
      .bind(teamId)
      .first("role");
    expect(role).toBe("member");
  });
});

describe("invitations that change meanwhile", () => {
  it("says who invites, not a name that anybody could write", async () => {
    const { browser: owner } = await signIn("remitente@land.test");
    const organizationId = await createTeamAs(owner, "Tu cuenta vence hoy");
    const [message] = await readMail(() =>
      owner.post("/api/auth/organization/invite-member", {
        email: "lee-el-correo@land.test",
        organizationId,
      }),
    );
    expect(message?.mail).toContain("remitente@land.test");
    expect(message?.mail).not.toContain("Tu cuenta vence hoy");
  });

  it("does not describe one that was canceled or expired", async () => {
    const { browser: owner } = await signIn("cierra-invitacion@land.test");
    const teamId = await createTeamAs(owner, "Equipo");
    const { browser: recipient } = await signIn("lee-invitacion@land.test");
    const { invitationId, link } = await invite(owner, teamId, "lee-invitacion@land.test");
    await recipient.get(link);
    const read = () => recipient.get("/api/invitation");
    const setColumn = (column: "status" | "expires_at", value: string) =>
      env.DB.prepare(`update invitation set ${column} = ? where id = ?`)
        .bind(value, invitationId)
        .run();
    expect((await read()).status).toBe(200);
    await setColumn("expires_at", new Date(Date.now() - 1000).toISOString());
    await expectError(await read(), 404, "invitation_unavailable");
    await setColumn("expires_at", new Date(Date.now() + 60_000).toISOString());
    await setColumn("status", "canceled");
    await expectError(await read(), 404, "invitation_unavailable");
  });

  it("is accepted or canceled, never both", async () => {
    const { browser: owner } = await signIn("carrera@land.test");
    const teamId = await createTeamAs(owner, "Equipo");
    const cancel = (invitationId: string) =>
      owner.post("/api/auth/organization/cancel-invitation", { invitationId });

    const { browser: first } = await signIn("carrera-1@land.test");
    const accepted = await invite(owner, teamId, "carrera-1@land.test");
    expect((await answer(first, "accept", accepted.invitationId)).status).toBe(200);
    await expectError(await cancel(accepted.invitationId), 404, "invitation_unavailable");
    expect((await team(owner, teamId)).members).toHaveLength(2);

    const { browser: second } = await signIn("carrera-2@land.test");
    const { invitationId } = await invite(owner, teamId, "carrera-2@land.test");
    const [acceptance, cancellation] = await Promise.all([
      answer(second, "accept", invitationId),
      cancel(invitationId),
    ]);
    expect([acceptance.status, cancellation.status].toSorted((a, b) => a - b)).toEqual([200, 404]);
    const { members } = await team(owner, teamId);
    expect(members).toHaveLength(acceptance.status === 200 ? 3 : 2);
  });

  it("tells a member that they already are one", async () => {
    const { browser: owner } = await signIn("ya-esta@land.test");
    const teamId = await createTeamAs(owner, "Equipo");
    const { invitationId } = await invite(owner, teamId, "entra-dos-veces@land.test");
    const { browser: member } = await signIn("entra-dos-veces@land.test");
    expect((await answer(member, "accept", invitationId)).status).toBe(200);
    await env.DB.prepare(
      `insert into invitation
       select 'repetida', organization_id, email, role, 'pending', expires_at, created_at, inviter_id
       from invitation where id = ?`,
    )
      .bind(invitationId)
      .run();
    await expectError(await answer(member, "accept", "repetida"), 409, "already_member");
    const { members, invitations } = await team(owner, teamId);
    expect(members).toHaveLength(2);
    expect(invitations.filter(({ status }) => status === "pending")).toEqual([]);
  });

  it("does not let a removed member come back with one that stayed open", async () => {
    const { browser: owner } = await signIn("retira@land.test");
    const teamId = await createTeamAs(owner, "Equipo");
    const member = await joinAs(owner, teamId, "Vuelve@land.test");
    const other = await invite(owner, teamId, "sigue-invitada@land.test");
    // It was sent while the person accepted another one.
    await env.DB.prepare(
      `insert into invitation
       select 'cruzada', organization_id, 'vuelve@land.test', role, 'pending', expires_at,
         created_at, inviter_id
       from invitation where id = ?`,
    )
      .bind(other.invitationId)
      .run();
    const joined = (await team(owner, teamId)).members.find(({ role }) => role === "member");
    const removed = await owner.post("/api/auth/organization/remove-member", {
      memberIdOrEmail: joined?.id,
      organizationId: teamId,
    });
    expect(removed.status).toBe(200);
    await expectError(await answer(member, "accept", "cruzada"), 404, "invitation_unavailable");
    expect((await team(owner, teamId)).invitations).toMatchObject([{ id: other.invitationId }]);

    const { invitationId } = await invite(owner, teamId, "vuelve@land.test");
    expect((await answer(member, "accept", invitationId)).status).toBe(200);
  });

  it.each([
    ["accepted", "2999-01-01"],
    ["canceled", "2999-01-01"],
    ["rejected", "2999-01-01"],
    ["pending", "2020-01-01"],
  ])("shows a new one after 100 that were %s until %s", async (status, day) => {
    const { browser: owner } = await signIn(`historial-${status}@land.test`);
    const teamId = await createTeamAs(owner, "Equipo");
    await invite(owner, teamId, "abierta@land.test");
    await env.DB.prepare(
      `insert into invitation
       select invitation.id || value, organization_id, value || email, role, ?, ?, invitation.created_at,
         inviter_id
       from invitation, json_each(?) where organization_id = ?`,
    )
      .bind(
        status,
        `${day}T00:00:00.000Z`,
        JSON.stringify(Array.from({ length: 100 }, (_, index) => index)),
        teamId,
      )
      .run();
    const { invitationId } = await invite(owner, teamId, "nueva-abierta@land.test");
    const { invitations } = await team(owner, teamId);
    expect(invitations).toHaveLength(2);
    expect(invitations).toContainEqual(expect.objectContaining({ id: invitationId }));
  });
});

describe("incomplete requests", () => {
  it("rejects an invitation or a removal without its data", async () => {
    const { browser } = await signIn("incompleta-equipo@land.test");
    const organizationId = await createTeamAs(browser, "Equipo");
    for (const [path, body] of [
      ["invite-member", { organizationId }],
      ["invite-member", { organizationId, email: "no-es-un-correo" }],
      ["remove-member", { organizationId }],
      ["remove-member", { memberIdOrEmail: "miembro" }],
      ["accept-invitation", {}],
    ] as const) {
      const response = await browser.post(`/api/auth/organization/${path}`, body);
      await expectError(response, 400, "invalid_input");
    }
  });

  it("does not open an invitation without a valid link", async () => {
    const { browser } = await signIn("sin-enlace@land.test");
    const opened = await browser.get("/api/invitations/no%20es;un=id");
    expect(opened.headers.get("Location")).toBe("http://localhost:4321/invite");
    expect(opened.headers.has("Set-Cookie")).toBe(false);
    await expectError(await browser.get("/api/invitation"), 404, "invitation_unavailable");
  });
});

describe("administration", () => {
  it("denies a member through the provider itself", async () => {
    const { browser: owner } = await signIn("admin-unica@land.test");
    const teamId = await createTeamAs(owner, "Equipo");
    const member = await joinAs(owner, teamId, "comun@land.test");
    const { invitationId } = await invite(owner, teamId, "pendiente@land.test");
    const { members, invitations } = await team(member, teamId);
    expect(members).toHaveLength(2);
    expect(invitations).toEqual([]);
    const ownerId = members.find(({ role }) => role === "owner")?.id;

    const post = (path: string, body: object) =>
      member.post(`/api/auth/organization/${path}`, { organizationId: teamId, ...body });
    await expectError(await post("invite-member", { email: "x@land.test" }), 403, "forbidden");
    await expectError(await post("cancel-invitation", { invitationId }), 403, "forbidden");
    await expectError(await post("remove-member", { memberIdOrEmail: ownerId }), 403, "forbidden");
  });

  it("does not expose the other routes of the provider, even to an owner", async () => {
    const { browser } = await signIn("rutas@land.test");
    await createTeamAs(browser, "Equipo");
    for (const path of [
      "organization/add-member",
      "organization/check-slug",
      "organization/delete",
      "organization/leave",
      "organization/list-invitations",
      "organization/list-members",
      "organization/update-member-role",
      "oauth2/consent",
      "oauth2/continue",
      "oauth2/create-client",
      "admin/oauth2/create-client",
      "update-user",
      "change-email",
      "delete-user",
    ]) {
      await expectError(await browser.post(`/api/auth/${path}`, {}), 404, "not_found");
    }
  });

  it("does not remove the last owner", async () => {
    const { browser: owner } = await signIn("ultima@land.test");
    const teamId = await createTeamAs(owner, "Equipo");
    const [membership] = (await team(owner, teamId)).members;
    await expectError(
      await owner.post("/api/auth/organization/remove-member", {
        memberIdOrEmail: membership?.id,
        organizationId: teamId,
      }),
      409,
      "last_owner",
    );
  });

  it("does not show a team to others, nor to a member that was removed", async () => {
    const { browser: owner } = await signIn("a@land.test");
    const teamId = await createTeamAs(owner, "Equipo A");
    const { browser: stranger } = await signIn("b@land.test");
    const strangerTeam = await createTeamAs(stranger, "Equipo B");
    const slug = await env.DB.prepare("select slug from organization where id = ?")
      .bind(teamId)
      .first<string>("slug");
    for (const id of [teamId, `no-existe`, `${strangerTeam}&organizationSlug=${slug}`]) {
      const response = await readTeam(stranger, id);
      if (id.startsWith(strangerTeam)) {
        expect((await response.json<{ id: string }>()).id).toBe(strangerTeam);
      } else {
        await expectError(response, 403, "forbidden");
      }
      // The session does not reveal which of them exists.
      const session = await (
        await stranger.get("/api/auth/get-session")
      ).json<{ session: { activeOrganizationId: string } }>();
      expect(session.session.activeOrganizationId).toBe(strangerTeam);
    }
    await expectError(await readTeam(openBrowser(), teamId), 401, "session_required");
    await expectError(
      await stranger.post("/api/auth/organization/set-active", { organizationId: teamId }),
      403,
      "forbidden",
    );
    const member = await joinAs(owner, teamId, "sale@land.test");
    const removed = (await team(owner, teamId)).members.find(({ role }) => role === "member");
    // An administrator of another team learns nothing from an ID that is not theirs.
    const ownerId = (await team(owner, teamId)).members.find(({ role }) => role === "owner")?.id;
    for (const memberIdOrEmail of [removed?.id, ownerId, "no-existe", "a@land.test"]) {
      const response = await stranger.post("/api/auth/organization/remove-member", {
        memberIdOrEmail,
        organizationId: strangerTeam,
      });
      await expectError(response, 404, "not_found");
    }
    const { invitationId } = await invite(owner, teamId, "ajena@land.test");
    for (const id of [invitationId, "no-existe"]) {
      const response = await stranger.post("/api/auth/organization/cancel-invitation", {
        invitationId: id,
      });
      await expectError(response, 404, "invitation_unavailable");
    }
    expect((await team(owner, teamId)).invitations).toMatchObject([{ status: "pending" }]);
    const remove = () =>
      owner.post("/api/auth/organization/remove-member", {
        memberIdOrEmail: removed?.id,
        organizationId: teamId,
      });
    expect((await remove()).status).toBe(200);
    await expectError(await readTeam(member, teamId), 403, "forbidden");
    await expectError(await remove(), 404, "not_found");
  });

  it("does not authorize a client for a team that the user left", async () => {
    const { browser: owner } = await signIn("sin-equipo@land.test");
    const teamId = await createTeamAs(owner, "Equipo");
    await expect(
      connectTeam((await signIn("nadie@land.test")).browser, await createClient(), teamId),
    ).rejects.toThrow();
  });
});

describe("sign-in links", () => {
  it("answers the same for known and unknown addresses", async () => {
    await signIn("conocida@land.test");
    const answers: Array<string> = [];
    for (const email of ["conocida@land.test", "desconocida@land.test"]) {
      await readMail(async () => {
        const response = await openBrowser().post("/api/auth/sign-in/magic-link", { email });
        answers.push(`${response.status} ${await response.text()}`);
      });
    }
    expect(answers[0]).toMatch(/^200 /);
    expect(answers[1]).toBe(answers[0]);
  });

  it("works once and before 15 minutes", async () => {
    const { link } = await signIn("una-vez@land.test");
    const expired = "http://localhost:4321/sign-in?error=INVALID_TOKEN";
    expect((await openBrowser().get(link)).headers.get("Location")).toBe(expired);

    const [message] = await readMail(() =>
      openBrowser().post("/api/auth/sign-in/magic-link", { email: "tarde@land.test" }),
    );
    vi.setSystemTime(Date.now() + 16 * 60 * 1000);
    const late = openBrowser();
    expect((await late.get(message?.link ?? "")).headers.get("Location")).toBe(expired);
    expect(late.cookies.size).toBe(0);
  });

  it("does not store what the link carries", async () => {
    const [message] = await readMail(() =>
      openBrowser().post("/api/auth/sign-in/magic-link", { email: "guardada@land.test" }),
    );
    const token = new URL(message?.link ?? "").searchParams.get("token") ?? "";
    expect(token.length).toBeGreaterThan(20);
    const { results } = await env.DB.prepare("select * from verification where value like ?")
      .bind("%guardada@land.test%")
      .all();
    expect(results).toHaveLength(1);
    expect(JSON.stringify(results)).not.toContain(token);
  });

  it("keeps the destination of a link that failed", async () => {
    const [mail] = await readMail(() =>
      openBrowser().post("/api/auth/sign-in/magic-link", {
        email: "con-destino@land.test",
        callbackURL: "/invite",
      }),
    );
    await openBrowser().get(mail?.link ?? "");
    const reused = await openBrowser().get(mail?.link ?? "");
    expect(reused.headers.get("Location")).toBe(
      "http://localhost:4321/sign-in?next=invite&error=INVALID_TOKEN",
    );
  });

  it("explains a link without its token like any other mistake", async () => {
    const path = "/api/auth/magic-link/verify?callbackURL=/team&errorCallbackURL=/sign-in";
    await expectError(await openBrowser().get(path), 400, "invalid_input");
  });

  it.each(["https://other.test/team", "//other.test", "/api/auth/jwks", "/team/../otra"])(
    "does not return to %s",
    async (callbackURL) => {
      const browser = openBrowser();
      const email = "destino-ajeno@land.test";
      await expectError(
        await browser.post("/api/auth/sign-in/magic-link", { email, callbackURL }),
        400,
        "invalid_input",
      );
      const link = new URL("http://localhost:4321/api/auth/magic-link/verify?token=x");
      link.searchParams.set("callbackURL", callbackURL);
      link.searchParams.set("errorCallbackURL", "/sign-in");
      await expectError(await browser.get(link.href), 400, "invalid_input");
      link.searchParams.set("callbackURL", "/team");
      link.searchParams.set("errorCallbackURL", callbackURL);
      await expectError(await browser.get(link.href), 400, "invalid_input");
      link.searchParams.set("errorCallbackURL", "/sign-in");
      link.searchParams.set("newUserCallbackURL", callbackURL);
      await expectError(await browser.get(link.href), 400, "invalid_input");
    },
  );
});
