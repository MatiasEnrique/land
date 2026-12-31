import { confirmAction } from "./confirmation";
import { askLand, explain, requestLand } from "./outcome";
import type { Failure, Outcome } from "./outcome";
import { confirmAccount, showExpiredSession } from "./session";
import { whileBusy } from "./submission";
import { announce, element, fromTemplate, readableDate, silence } from "./view";

interface Connection {
  id: string;
  client_name: string | null;
  team_name: string;
  created_at: string;
}

const list = element("[data-connections]");
const empty = element("[data-no-connections]");
const loading = element("[data-connections-loading]");
const message = element("[data-connections-message]");
const retry = element("[data-connections-retry]");

type Answer = Promise<Outcome<{ items: Array<Connection> }>>;

let latest: Answer | null = null;

export function readConnections(): Answer {
  return askLand("/api/connections");
}

export async function openConnections(answer = readConnections()): Promise<void> {
  silence(message);
  retry.hidden = true;
  loading.hidden = false;
  await showList(answer);
  loading.hidden = true;
}

/** Returns false if the list could not be read. The message then explains why. */
async function showList(answer: Answer): Promise<boolean> {
  latest = answer;
  const reply = await answer;
  if (latest !== answer) {
    // A newer answer is on its way and has the same changes.
    return true;
  }
  if (!reply.ok) {
    list.replaceChildren();
    empty.hidden = true;
    showFailure(reply.failure);
    retry.hidden = false;
    element("button", retry).onclick = () => void openConnections();
    return false;
  }
  list.replaceChildren(...reply.data.items.map(renderConnection));
  empty.hidden = reply.data.items.length > 0;
  return true;
}

function renderConnection(connection: Connection): HTMLElement {
  const row = fromTemplate("connection");
  const client = connection.client_name ?? "Cliente sin nombre";
  const disconnect = element<HTMLButtonElement>("[data-disconnect]", row);
  element("[data-client]", row).textContent = client;
  element("[data-team]", row).textContent = connection.team_name;
  element("[data-created-at]", row).textContent = readableDate(connection.created_at);
  disconnect.ariaLabel = `Desconectar ${client} del equipo ${connection.team_name}`;
  disconnect.addEventListener("click", () => {
    void confirmDisconnection(connection.id, client, connection.team_name, disconnect);
  });
  return row;
}

async function confirmDisconnection(
  id: string,
  client: string,
  team: string,
  button: HTMLButtonElement,
): Promise<void> {
  const confirmed = await confirmAction({
    title: `¿Desconectar ${client}?`,
    text: `Deja de tener acceso al equipo ${team}. Tus otras conexiones siguen activas.`,
    accept: "Desconectar",
  });
  if (!confirmed) {
    return;
  }
  await whileBusy(button, "Desconectando…", async () => {
    silence(message);
    const reply = await requestLand(`/api/connections/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    if (!reply.ok && reply.failure.code !== "not_found") {
      return showFailure(reply.failure);
    }
    if (!reply.ok) {
      // Another tab disconnected it first, or the connection belongs to another account.
      await confirmAccount();
    }
    if (!(await showList(readConnections()))) {
      return;
    }
    announce(message, `Desconectaste ${client} del equipo ${team}.`, "success");
    element("#connections-title").focus();
  });
}

function showFailure(failure: Failure): void {
  if (failure.code === "session_required") {
    showExpiredSession();
  } else {
    announce(message, explain(failure), "error");
  }
}
