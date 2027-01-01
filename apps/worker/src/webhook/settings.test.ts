import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTeam, joinTeam, removeMember, setRole } from "../../test/team-fixture";
import type { Actor } from "../auth/actor";
import { findWebhook, readWebhook, removeWebhook, saveWebhook } from "./settings";

const origin = "https://land.ciber.ar";
const url = "https://hooks.example.com/secreto";

let send = vi.spyOn(globalThis, "fetch");
beforeEach(() => {
  send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response());
});
afterEach(() => vi.restoreAllMocks());

async function joinAs(role: string, teamId?: string) {
  const actor = await joinTeam(teamId ?? (await createTeam()));
  await setRole(actor, role);
  return actor;
}

const save = (actor: Actor, body: unknown = { url }) =>
  saveWebhook(env.DB, actor, "merge", {
    body: new TextEncoder().encode(JSON.stringify(body)).buffer,
    origin,
  });

it.each(["owner", "admin"])("lets the %s set, replace and remove the address", async (role) => {
  const actor = await joinAs(role);
  expect(await (await readWebhook(env.DB, actor, "merge")).json()).toEqual({ host: null });
  expect(await (await save(actor)).json()).toEqual({ host: "hooks.example.com" });
  expect(await findWebhook(env.DB, actor.teamId, "merge")).toBe(url);
  expect(send).toHaveBeenCalledExactlyOnceWith(
    url,
    expect.objectContaining({ body: '{"event":"test"}' }),
  );

  expect(await (await save(actor, { url: "https://otro.example.com/x" })).json()).toEqual({
    host: "otro.example.com",
  });
  const shown = await (await readWebhook(env.DB, actor, "merge")).text();
  expect(shown).toBe('{"host":"otro.example.com"}');

  for (const _ of ["first", "again"]) {
    expect((await removeWebhook(env.DB, actor, "merge")).status).toBe(204);
    expect(await findWebhook(env.DB, actor.teamId, "merge")).toBeNull();
  }
});

it("denies members and other teams without calling anyone", async () => {
  const owner = await joinAs("owner");
  await save(owner);
  send.mockClear();
  const outsider = await joinAs("owner");
  for (const actor of [
    await joinAs("member", owner.teamId),
    { ...outsider, teamId: owner.teamId },
    { ...owner, teamId: "desconocido" },
  ]) {
    for (const response of [
      await readWebhook(env.DB, actor, "merge"),
      await save(actor, { url: "https://otro.example.com/" }),
      await removeWebhook(env.DB, actor, "merge"),
    ]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ code: "forbidden" });
    }
  }
  expect(send).not.toHaveBeenCalled();
  expect(await findWebhook(env.DB, owner.teamId, "merge")).toBe(url);
});

it("keeps the previous address when the new one is invalid or does not answer", async () => {
  const owner = await joinAs("owner");
  await save(owner);
  send.mockClear();
  for (const body of [{ url: "http://hooks.example.com/" }, { url: 7 }, {}, null, "texto"]) {
    const response = await save(owner, body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: "invalid_input" });
  }
  expect(send).not.toHaveBeenCalled();

  send.mockImplementation(async () => new Response("no existe", { status: 404 }));
  const response = await save(owner, { url: "https://otro.example.com/" });
  expect(response.status).toBe(422);
  expect(await response.json()).toEqual({ code: "webhook_failed" });
  expect(await findWebhook(env.DB, owner.teamId, "merge")).toBe(url);
});

it.each([
  ["leaves the team", (actor: Actor) => removeMember(actor)],
  ["stops administering it", (actor: Actor) => setRole(actor, "member")],
])("does not store the address of someone who %s during the call", async (_name, lose) => {
  const owner = await joinAs("owner");
  send.mockImplementation(async () => {
    await lose(owner);
    return new Response();
  });
  expect((await save(owner)).status).toBe(403);
  expect(await findWebhook(env.DB, owner.teamId, "merge")).toBeNull();
});

it("keeps one address for each queue", async () => {
  const owner = await joinAs("owner");
  await save(owner);
  const review = new TextEncoder().encode('{"url":"https://revisa.example.com/x"}').buffer;
  await saveWebhook(env.DB, owner, "review", { body: review, origin });
  expect(await (await readWebhook(env.DB, owner, "review")).json()).toEqual({
    host: "revisa.example.com",
  });
  await removeWebhook(env.DB, owner, "merge");
  expect(await findWebhook(env.DB, owner.teamId, "merge")).toBeNull();
  expect(await findWebhook(env.DB, owner.teamId, "review")).toBe("https://revisa.example.com/x");
});

it("disappears with its team", async () => {
  const owner = await joinAs("owner");
  await save(owner);
  await env.DB.prepare("delete from organization where id = ?").bind(owner.teamId).run();
  expect(await findWebhook(env.DB, owner.teamId, "merge")).toBeNull();
});
