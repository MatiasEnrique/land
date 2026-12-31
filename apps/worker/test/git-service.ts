import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

const gitRequest = z.object({
  /** Folder of the repository, relative to the temporary folder of this run. */
  folder: z.string(),
  args: z.array(z.string()),
  /** Files to write in the folder before running Git. */
  files: z.record(z.string(), z.string()).default({}),
});

const environment = {
  PATH: process.env["PATH"],
  GIT_AUTHOR_EMAIL: "ensayo@land.test",
  GIT_AUTHOR_NAME: "Ensayo",
  GIT_COMMITTER_EMAIL: "ensayo@land.test",
  GIT_COMMITTER_NAME: "Ensayo",
  // The configuration of this machine must not change the result.
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

let root: Promise<string> | undefined;

async function createRoot() {
  const folder = await mkdtemp(join(tmpdir(), "land-git-"));
  process.once("exit", () => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

/** Run Git for tests, which execute in workerd and cannot start a process. */
export async function runGit(input: unknown): Promise<{ ok: boolean; output: string }> {
  const { folder, args, files } = gitRequest.parse(input);
  root ??= createRoot();
  const cwd = join(await root, folder);
  await mkdir(cwd, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(cwd, name)), { recursive: true });
    await writeFile(join(cwd, name), content);
  }
  return new Promise((resolve) => {
    execFile("git", args, { cwd, env: environment }, (error, stdout, stderr) => {
      resolve({ ok: error === null, output: error === null ? stdout.trim() : stderr });
    });
  });
}
