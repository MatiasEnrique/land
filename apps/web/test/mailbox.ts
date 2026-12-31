import { readFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { workerLog } from "./environment";

const message = /^\[correo local\] Para: (?<to>\S+)\n[^]*?(?<link>https?:\/\/\S+)/gm;

async function readLinks(address: string, path: string) {
  const output = await readFile(workerLog, "utf8");
  return [...output.matchAll(message)].flatMap(({ groups }) =>
    groups?.["to"] === address && groups["link"]?.includes(path) ? [groups["link"]] : [],
  );
}

export type Mailbox = ReturnType<typeof openMailbox>;

/** The mail that the Worker sent to an address. Each call waits for the next unread message. */
export function openMailbox(address: string) {
  const reader = (path: string) => {
    let read = 0;
    return async () => {
      let link: string | undefined;
      await expect
        .poll(async () => (link = (await readLinks(address, path))[read]), {
          message: `mail to ${address} with ${path}`,
          intervals: [20, 50, 100],
        })
        .toBeDefined();
      read += 1;
      return link ?? "";
    };
  };
  return {
    nextSignInLink: reader("/api/auth/magic-link/verify"),
    nextInvitationLink: reader("/api/invitations/"),
  };
}
