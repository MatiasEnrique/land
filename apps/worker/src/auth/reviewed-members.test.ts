import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import {
  createTeam,
  joinAsAdmin,
  joinTeam,
  removeMember,
  reviewChangesOf,
  setRole,
} from "../../test/team-fixture";
import type { Actor } from "./actor";
import { listReviewedMembers, requireReview, skipReview } from "./reviewed-members";

const read = async (administrator: Actor) =>
  (await listReviewedMembers(env.DB, administrator)).json();

it.each(["owner", "admin"])("lets the %s choose whose changes are reviewed", async (role) => {
  const administrator = await joinTeam(await createTeam());
  await setRole(administrator, role);
  const member = await joinTeam(administrator.teamId);
  expect(await read(administrator)).toEqual({ user_ids: [] });
  for (const _ of ["first", "again"]) {
    expect((await requireReview(env.DB, administrator, member.userId)).status).toBe(204);
    expect(await read(administrator)).toEqual({ user_ids: [member.userId] });
  }
  // An administrator can also be reviewed.
  await requireReview(env.DB, administrator, administrator.userId);
  for (const _ of ["first", "again"]) {
    expect((await skipReview(env.DB, administrator, member.userId)).status).toBe(204);
    expect(await read(administrator)).toEqual({ user_ids: [administrator.userId] });
  }
});

it("denies members and other teams, who cannot take themselves out of review", async () => {
  const administrator = await joinAsAdmin(await createTeam());
  const member = await joinTeam(administrator.teamId);
  const stranger = await joinAsAdmin(await createTeam());
  await reviewChangesOf(member);
  for (const actor of [
    member,
    { ...stranger, teamId: administrator.teamId },
    { ...administrator, teamId: "desconocido" },
  ]) {
    for (const response of [
      await listReviewedMembers(env.DB, actor),
      await requireReview(env.DB, actor, administrator.userId),
      await skipReview(env.DB, actor, member.userId),
    ]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ code: "forbidden" });
    }
  }
  expect(await read(administrator)).toEqual({ user_ids: [member.userId] });
  expect(await read(stranger)).toEqual({ user_ids: [] });
});

it("only accepts members of the team", async () => {
  const administrator = await joinAsAdmin(await createTeam());
  const stranger = await joinTeam(await createTeam());
  for (const userId of [stranger.userId, "desconocido"]) {
    const response = await requireReview(env.DB, administrator, userId);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: "not_found" });
  }
  expect(await read(administrator)).toEqual({ user_ids: [] });
});

it("keeps the setting when the person leaves the team, and not when the team disappears", async () => {
  const administrator = await joinAsAdmin(await createTeam());
  const member = await joinTeam(administrator.teamId);
  await requireReview(env.DB, administrator, member.userId);
  await removeMember(member);
  expect(await read(administrator)).toEqual({ user_ids: [member.userId] });
  await env.DB.prepare("delete from organization where id = ?").bind(administrator.teamId).run();
  const count = env.DB.prepare("select count(*) as rows from reviewed_member where user_id = ?");
  expect(await count.bind(member.userId).first("rows")).toBe(0);
});
