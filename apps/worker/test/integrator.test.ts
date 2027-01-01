import type { JSONObject } from "@modelcontextprotocol/client";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createTeamAs, joinAs, ORIGIN, signIn } from "./browser";
import type { Browser } from "./browser";
import { callTool, connectMcp } from "./mcp-client";
import { connectTeam, createClient } from "./oauth-client";

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- vitest.config.ts adds it.
const { GIT } = env as Env & { GIT: Fetcher };
const REMOTE = "remote.git";
const TARGET = "refs/heads/main";

const listed = z.array(
  z.object({
    attempt_id: z.string(),
    source_sha: z.string(),
    state: z.string(),
    publication: z
      .object({ publication_id: z.string(), candidate_sha: z.string(), base_sha: z.string() })
      .nullable(),
  }),
);

const open: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()));
});

/** Run Git through `git-service.ts` and return whether it succeeded, for the steps that can fail. */
async function tryGit(request: {
  folder: string;
  args: Array<string>;
  files?: Record<string, string>;
}) {
  const response = await GIT.fetch("http://git", { method: "POST", body: JSON.stringify(request) });
  return response.json<{ ok: boolean; output: string }>();
}

async function git(folder: string, args: Array<string>, files: Record<string, string> = {}) {
  const { ok, output } = await tryGit({ folder, args, files });
  expect(ok, `git ${args.join(" ")}: ${output}`).toBe(true);
  return output;
}

/** An MCP client with its own OAuth connection, as each machine of the team has. */
async function connect(browser: Browser, teamId: string) {
  const { access_token: token } = await connectTeam(browser, await createClient(), teamId);
  const client = await connectMcp((url, init) => exports.default.fetch(url, init), {
    baseUrl: ORIGIN,
    token,
  });
  open.push(client);

  const tryCall = (name: string, input: JSONObject) => callTool(client, name, input);
  async function call(name: string, input: JSONObject) {
    const result = await tryCall(name, input);
    if (!result.ok) {
      throw new Error(`${name}: ${result.error.code}`);
    }
    return result.data;
  }
  return {
    call,
    tryCall,
    write: (name: string, input: JSONObject) =>
      call(name, { idempotency_key: crypto.randomUUID(), ...input }),
    async list(input: JSONObject = {}) {
      return listed.parse((await call("list", input))["items"]);
    },
  };
}

type Connection = Awaited<ReturnType<typeof connect>>;

/** A team with an author, an integrator and a remote that has one commit in main. */
async function createProject() {
  const id = crypto.randomUUID();
  const { browser: owner } = await signIn(`autora-${id}@land.test`);
  const teamId = await createTeamAs(owner, "Equipo");
  const member = await joinAs(owner, teamId, `integra-${id}@land.test`);
  const remote = `${id}/${REMOTE}`;
  const repo = `github.com/equipo/${id}`;

  await git(remote, ["init", "--bare", "--initial-branch=main"]);
  await git(remote, ["config", "core.logAllRefUpdates", "always"]);
  const work = await clone("author");
  await git(work, ["add", "."], { "shared.txt": "base\n" });
  await git(work, ["commit", "-m", "base"]);
  await git(work, ["push", "origin", `HEAD:${TARGET}`]);

  /** Start on a machine without anything from the others, as after replacing one. */
  async function clone(machine: string) {
    const folder = `${id}/${machine}`;
    await git(id, ["clone", REMOTE, machine]);
    return folder;
  }

  const author = await connect(owner, teamId);
  return {
    remote,
    repo,
    author,
    clone,
    connectOwner: () => connect(owner, teamId),
    connectMember: () => connect(member, teamId),

    /** Commit files in a branch that starts at main, push it and queue its exact version. */
    async submit(branch: string, files: Record<string, string>, input: JSONObject = {}) {
      await git(work, ["fetch", "origin"]);
      await git(work, ["switch", "--force-create", branch, "origin/main"]);
      await git(work, ["add", "."], files);
      await git(work, ["commit", "-m", branch]);
      await git(work, ["push", "--force", "origin", branch]);
      const { attempt_id: attemptId } = await author.write("submit", {
        repo,
        source_ref: `refs/heads/${branch}`,
        source_sha: await git(work, ["rev-parse", "HEAD"]),
        target_ref: TARGET,
        ...input,
      });
      return z.string().parse(attemptId);
    },

    /** Add a commit to a branch in the remote without queueing it. */
    async pushMore(branch: string, files: Record<string, string>) {
      await git(work, ["switch", branch]);
      await git(work, ["add", "."], files);
      await git(work, ["commit", "-m", "más cambios"]);
      await git(work, ["push", "origin", branch]);
    },

    /** Subjects of the commits in main, newest first. */
    log: async () => (await git(remote, ["log", "--format=%s", TARGET])).split("\n"),

    /** Updates that main received after the first commit. */
    async countPushes() {
      return (await git(remote, ["reflog", "--format=%H", TARGET])).split("\n").length - 1;
    },
  };
}

/** The checks of this repository fail while it has a file with this name. */
async function passesChecks(folder: string, commit: string) {
  return !(await tryGit({ folder, args: ["cat-file", "-e", `${commit}:roto.txt`] })).ok;
}

/** Whether the target passes the checks and stops passing them with this version alone. */
async function breaksChecks(folder: string, baseSha: string, sourceSha: string) {
  const candidateSha = await git(folder, ["rev-parse", "HEAD"]);
  await git(folder, ["switch", "--detach", baseSha]);
  await git(folder, ["merge", "--squash", sourceSha]);
  await git(folder, ["commit", "-m", "sola"]);
  const isBroken = (await passesChecks(folder, baseSha)) && !(await passesChecks(folder, "HEAD"));
  await git(folder, ["switch", "--detach", candidateSha]);
  return isBroken;
}

/**
 * Claim and build one candidate, in the order of the list unless the integrator chooses another.
 * Return to the author what conflicts or breaks the checks.
 */
async function prepare(integrator: Connection, folder: string, attemptIds?: Array<string>) {
  await git(folder, ["fetch", "origin"]);
  await git(folder, ["switch", "--detach", "origin/main"]);
  const baseSha = await git(folder, ["rev-parse", "HEAD"]);
  const items: Array<{ attempt_id: string; claim_id: string }> = [];
  const versions = new Map(
    (await integrator.list()).map((attempt) => [attempt.attempt_id, attempt.source_sha]),
  );
  for (const attemptId of attemptIds ?? versions.keys()) {
    const sourceSha = versions.get(attemptId) ?? "";
    const lease = await integrator.write("claim", { attempt_id: attemptId });
    expect(lease["policy"]).toBe("squash");
    const item = { attempt_id: attemptId, claim_id: z.string().parse(lease["claim_id"]) };
    if (!(await tryGit({ folder, args: ["cat-file", "-e", `${sourceSha}^{commit}`] })).ok) {
      await integrator.write("conflict", { ...item, reason: "missing_commit" });
    } else if ((await tryGit({ folder, args: ["merge", "--squash", sourceSha] })).ok) {
      await git(folder, ["commit", "-m", `integra ${attemptId}`]);
      if (await passesChecks(folder, "HEAD")) {
        items.push(item);
        continue;
      }
      await git(folder, ["reset", "--hard", "HEAD~1"]);
      await ((await breaksChecks(folder, baseSha, sourceSha))
        ? integrator.write("conflict", { ...item, reason: "checks_failed" })
        : integrator.write("release", item));
    } else {
      await git(folder, ["reset", "--hard"]);
      await integrator.write("conflict", { ...item, reason: "merge_conflict" });
    }
  }
  return {
    publication_id: crypto.randomUUID(),
    base_sha: baseSha,
    candidate_sha: await git(folder, ["rev-parse", "HEAD"]),
    items,
  };
}

/** The only push that an authorization allows: without force, so it must be a fast-forward. */
function push(folder: string, candidateSha: string) {
  return tryGit({ folder, args: ["push", "origin", `${candidateSha}:${TARGET}`] });
}

/** What a restarted integrator can prove about a pending publication. */
async function inspect(folder: string, candidateSha: string, baseSha: string) {
  await git(folder, ["fetch", "origin"]);
  const args = ["merge-base", "--is-ancestor", candidateSha, "origin/main"];
  if ((await tryGit({ folder, args })).ok) {
    return { outcome: "accepted", evidence: "ancestor" };
  }
  const tip = await git(folder, ["rev-parse", "origin/main"]);
  return tip === baseSha ? null : { outcome: "rejected", evidence: "base_advanced" };
}

// Each journey starts dozens of Git processes, which a busy machine can take long to run.
describe("the integrator of a team with a real Git remote", { timeout: 60_000 }, () => {
  it("publishes A and B in one push while C goes back, and C returns first", async () => {
    const project = await createProject();
    const integrator = await project.connectMember();
    const folder = await project.clone("integrator");
    const a = await project.submit("a", { "a.txt": "a\n", "shared.txt": "a\n" });
    const b = await project.submit("b", { "b.txt": "b\n" });
    const c = await project.submit("c", { "c.txt": "c\n", "shared.txt": "c\n" });

    const candidate = await prepare(integrator, folder, [a, b, c]);
    expect(candidate.items.map((item) => item.attempt_id)).toEqual([a, b]);
    await integrator.write("begin_publish", candidate);
    expect((await push(folder, candidate.candidate_sha)).ok).toBe(true);
    await integrator.write("finish_publish", {
      publication_id: candidate.publication_id,
      outcome: "accepted",
      evidence: "push_accepted",
    });
    expect(await project.countPushes()).toBe(1);
    expect(await project.log()).toHaveLength(3);

    const d = await project.submit("d", { "d.txt": "d\n" });
    const corrected = await project.submit(
      "c",
      { "c.txt": "c\n", "shared.txt": "a y c\n" },
      { retry_of: c },
    );
    const next = await prepare(integrator, folder);
    expect(next.items.map((item) => item.attempt_id)).toEqual([corrected, d]);
    await integrator.write("begin_publish", next);
    expect((await push(folder, next.candidate_sha)).ok).toBe(true);
    await integrator.write("finish_publish", {
      publication_id: next.publication_id,
      outcome: "accepted",
      evidence: "push_accepted",
    });
    expect(await integrator.list()).toEqual([]);
    expect(await integrator.list({ state: "integrated" })).toHaveLength(4);
    expect(await git(project.remote, ["show", `${TARGET}:shared.txt`])).toBe("a y c");
    expect(await project.countPushes()).toBe(2);
  });

  it("integrates the version that was queued and reports the one that is missing", async () => {
    const project = await createProject();
    const integrator = await project.connectMember();
    const moved = await project.submit("a", { "a.txt": "a\n" });
    // The author keeps working in the branch and does not queue the new version.
    await project.pushMore("a", { "a.txt": "otra\n" });
    const missing = await project.submit(
      "b",
      { "b.txt": "b\n" },
      { source_sha: "0123456789".repeat(4) },
    );
    const folder = await project.clone("integrator");
    const candidate = await prepare(integrator, folder, [moved, missing]);
    expect(candidate.items.map((item) => item.attempt_id)).toEqual([moved]);
    await integrator.write("begin_publish", candidate);
    expect((await push(folder, candidate.candidate_sha)).ok).toBe(true);
    await integrator.write("finish_publish", {
      publication_id: candidate.publication_id,
      outcome: "accepted",
      evidence: "push_accepted",
    });
    expect(await git(project.remote, ["show", `${TARGET}:a.txt`])).toBe("a");
    const [returned] = z
      .array(z.object({ attempt_id: z.string(), reason: z.string().nullable() }))
      .parse((await project.author.call("list", { state: "conflict" }))["items"]);
    expect(returned).toEqual({ attempt_id: missing, reason: "missing_commit" });
  });

  it("returns the change that breaks the checks and takes its correction first", async () => {
    const project = await createProject();
    const integrator = await project.connectMember();
    const folder = await project.clone("integrator");
    const broken = await project.submit("a", { "a.txt": "a\n", "roto.txt": "a\n" });
    const good = await project.submit("b", { "b.txt": "b\n" });
    const candidate = await prepare(integrator, folder);
    expect(candidate.items.map((item) => item.attempt_id)).toEqual([good]);
    const [returned] = z
      .array(z.object({ attempt_id: z.string(), reason: z.string().nullable() }))
      .parse((await project.author.call("list", { state: "conflict" }))["items"]);
    expect(returned).toEqual({ attempt_id: broken, reason: "checks_failed" });

    const corrected = await project.submit("a", { "a.txt": "a\n" }, { retry_of: broken });
    expect((await integrator.list()).map((attempt) => attempt.attempt_id)).toEqual([corrected]);
    await integrator.write("begin_publish", candidate);
    expect((await push(folder, candidate.candidate_sha)).ok).toBe(true);
    expect(await project.log()).toEqual([`integra ${good}`, "base"]);
  });

  it("keeps the change in the queue when the target was already broken", async () => {
    const project = await createProject();
    const integrator = await project.connectMember();
    const other = await project.clone("other");
    await git(other, ["add", "."], { "roto.txt": "a\n" });
    await git(other, ["commit", "-m", "rompe main"]);
    expect((await push(other, await git(other, ["rev-parse", "HEAD"]))).ok).toBe(true);
    const good = await project.submit("a", { "a.txt": "a\n" });

    const candidate = await prepare(integrator, await project.clone("integrator"));
    expect(candidate.items).toEqual([]);
    expect((await integrator.list()).map((attempt) => attempt.attempt_id)).toEqual([good]);
  });

  it("recovers an accepted push from another connection without pushing again", async () => {
    const project = await createProject();
    const integrator = await project.connectMember();
    const folder = await project.clone("integrator");
    await project.submit("a", { "a.txt": "a\n" });
    await project.submit("b", { "b.txt": "b\n" });
    const candidate = await prepare(integrator, folder);
    await integrator.write("begin_publish", candidate);
    // The remote accepts it, the answer is lost and the machine does not come back.
    await push(folder, candidate.candidate_sha);
    const other = await project.clone("other");
    await git(other, ["commit", "--allow-empty", "-m", "otro cambio"]);
    expect((await push(other, await git(other, ["rev-parse", "HEAD"]))).ok).toBe(true);

    const restarted = await project.connectOwner();
    const spare = await project.clone("spare");
    const pending = await restarted.list({ state: "publishing" });
    const [publication] = pending.map((attempt) => attempt.publication);
    expect(pending).toHaveLength(2);
    expect(publication).toMatchObject({ publication_id: candidate.publication_id });
    const { candidate_sha: candidateSha, base_sha: baseSha } = candidate;
    const proof = await inspect(spare, candidateSha, baseSha);
    expect(proof).toEqual({ outcome: "accepted", evidence: "ancestor" });
    await restarted.write("finish_publish", {
      publication_id: candidate.publication_id,
      ...proof,
    });

    expect(await restarted.list({ state: "integrated" })).toHaveLength(2);
    expect((await project.log())[0]).toBe("otro cambio");
    // One push for the candidate and one for the other change.
    expect(await project.countPushes()).toBe(2);
  });

  it("returns the batch when the remote rejects it and the branch did not move", async () => {
    const project = await createProject();
    const integrator = await project.connectMember();
    const folder = await project.clone("integrator");
    await project.submit("a", { "a.txt": "a\n" });
    const before = await integrator.list();
    const candidate = await prepare(integrator, folder);
    await integrator.write("begin_publish", candidate);
    await git(project.remote, ["config", "receive.hideRefs", TARGET]);
    const { ok, output } = await push(folder, candidate.candidate_sha);
    expect(ok).toBe(false);
    expect(output).toContain("[remote rejected]");
    await integrator.write("finish_publish", {
      publication_id: candidate.publication_id,
      outcome: "rejected",
      evidence: "push_rejected",
    });

    // Same versions, without claims: the next candidate needs new ones and another publication.
    expect(await integrator.list()).toEqual(before);
    expect(
      await integrator.tryCall("begin_publish", {
        ...candidate,
        idempotency_key: crypto.randomUUID(),
        publication_id: crypto.randomUUID(),
      }),
    ).toMatchObject({ ok: false, error: { code: "claims_not_current" } });
    expect(await project.countPushes()).toBe(0);
  });

  it("keeps a publication without proof and moves on until the remote gives it", async () => {
    const project = await createProject();
    const integrator = await project.connectMember();
    const folder = await project.clone("integrator");
    const a = await project.submit("a", { "a.txt": "a\n" });
    const b = await project.submit("b", { "b.txt": "b\n" });
    const uncertain = await prepare(integrator, folder, [a]);
    await integrator.write("begin_publish", uncertain);
    // The push timed out before it reached the remote, which the integrator cannot know.
    expect(await inspect(folder, uncertain.candidate_sha, uncertain.base_sha)).toBeNull();
    expect(
      await integrator.tryCall("claim", { idempotency_key: crypto.randomUUID(), attempt_id: a }),
    ).toMatchObject({ ok: false, error: { code: "unavailable" } });

    // Another integrator starts from the same base and enters first.
    const second = await project.connectOwner();
    const secondFolder = await project.clone("second");
    const winner = await prepare(second, secondFolder);
    expect(winner.items.map((item) => item.attempt_id)).toEqual([b]);
    expect(winner.base_sha).toBe(uncertain.base_sha);
    await second.write("begin_publish", winner);
    expect((await push(secondFolder, winner.candidate_sha)).ok).toBe(true);
    await second.write("finish_publish", {
      publication_id: winner.publication_id,
      outcome: "accepted",
      evidence: "push_accepted",
    });

    // Now the first candidate can no longer enter: its delayed push would not be a fast-forward.
    expect((await push(folder, uncertain.candidate_sha)).ok).toBe(false);
    const proof = await inspect(folder, uncertain.candidate_sha, uncertain.base_sha);
    expect(proof).toEqual({ outcome: "rejected", evidence: "base_advanced" });
    await integrator.write("finish_publish", {
      publication_id: uncertain.publication_id,
      ...proof,
    });

    const rebuilt = await prepare(integrator, folder);
    expect(rebuilt.base_sha).toBe(winner.candidate_sha);
    await integrator.write("begin_publish", rebuilt);
    expect(
      await integrator.tryCall("finish_publish", {
        idempotency_key: crypto.randomUUID(),
        publication_id: uncertain.publication_id,
        outcome: "accepted",
        evidence: "push_accepted",
      }),
    ).toMatchObject({ ok: false, error: { code: "publication_closed" } });
    const [pending] = await integrator.list({ state: "publishing" });
    expect(pending).toMatchObject({
      attempt_id: a,
      publication: { publication_id: rebuilt.publication_id },
    });
    expect((await push(folder, rebuilt.candidate_sha)).ok).toBe(true);
    await integrator.write("finish_publish", {
      publication_id: rebuilt.publication_id,
      outcome: "accepted",
      evidence: "push_accepted",
    });
    expect(await project.countPushes()).toBe(2);
  });
});
