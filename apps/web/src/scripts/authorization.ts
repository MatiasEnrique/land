import { showAccount } from "./account";
import { offerReceivedInvitation, onTeamJoined } from "./join-team";
import { askLand, explain } from "./outcome";
import type { Failure, Outcome } from "./outcome";
import { requireSession, showExpiredSession, showProblem } from "./session";
import { onSubmit, whileBusy } from "./submission";
import { listTeams } from "./teams";
import type { Team } from "./teams";
import { announce, element, fromTemplate, showView, silence } from "./view";

/** Data that the Worker verified. The name still comes from the client, so treat it as text. */
interface AuthorizationRequest {
  client_name: string | null;
  redirect_uri: string;
}

type Decision = { accept: true; team_id: string; user_id: string } | { accept: false };

const form = element<HTMLFormElement>("#consent");
const message = element('[data-view="consent"] .consent > [data-message]');
const heading = element('[data-view="consent"] h1');
const cancel = element<HTMLButtonElement>("[data-cancel-authorization]");

let query = "";
let userId = "";
let onlyTeam: Team | null = null;

export async function openAuthorization(oauthQuery: string): Promise<void> {
  query = oauthQuery;
  const retry = (): Promise<void> => openAuthorization(oauthQuery);
  const [session, request, teams] = await Promise.all([
    requireSession(retry),
    askLand<AuthorizationRequest>(`/api/authorization?${query}`),
    listTeams(),
  ]);
  if (session === null) {
    return;
  }
  if (!request.ok) {
    return showOpeningFailure(request.failure, retry);
  }
  if (!teams.ok) {
    return showOpeningFailure(teams.failure, retry);
  }

  userId = session.userId;
  element("[data-client-name]").textContent = request.data.client_name ?? "Cliente sin nombre";
  element("[data-return-to]").textContent = request.data.redirect_uri;
  showAccount(element("[data-identity]"), session.email);
  showTeams(teams.data);
  showView("consent", "keep-focus");
}

/** With several teams none is chosen beforehand, because the choice cannot be changed later. */
function showTeams(teams: Array<Team>): void {
  const [first, ...others] = teams;
  onlyTeam = others.length === 0 ? (first ?? null) : null;
  element("[data-join-first]").hidden = teams.length > 0;
  form.hidden = teams.length === 0;
  element("[data-authorize]").hidden = teams.length === 0;
  element("[data-only-team]").hidden = onlyTeam === null;
  element("[data-only-team-name]").textContent = onlyTeam?.name ?? "";
  element("[data-team-choice]").hidden = teams.length < 2;
  const choices = onlyTeam === null ? teams : [];
  const options = choices.map((team) => {
    const option = fromTemplate("team-option");
    element("bdi", option).textContent = team.name;
    element<HTMLInputElement>("input", option).value = team.id;
    return option;
  });
  element("[data-team-options]").replaceChildren(...options);
  if (teams.length === 0) {
    void offerReceivedInvitation();
  }
}

function readChosenTeam(): string | null {
  const chosen = onlyTeam?.id ?? form.querySelector<HTMLInputElement>(":checked")?.value ?? null;
  if (chosen === null) {
    announce(message, "Elegí un equipo para continuar.", "error");
    form.querySelector<HTMLInputElement>("input")?.focus();
  }
  return chosen;
}

async function decide(decision: Decision): Promise<void> {
  silence(message);
  const reply: Outcome<{ url: string }> = await askLand("/api/authorization", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ oauth_query: query, ...decision }),
  });
  if (!reply.ok) {
    return showDecisionFailure(reply.failure);
  }
  showView("leaving", "move-focus");
  location.assign(reply.data.url);
}

function showOpeningFailure(failure: Failure, retry: () => Promise<void>): void {
  if (failure.code === "authorization_expired") {
    showView("stale", "keep-focus");
  } else {
    showProblem(failure, retry);
  }
}

async function showDecisionFailure(failure: Failure): Promise<void> {
  if (failure.code === "session_required") {
    return showExpiredSession();
  }
  if (failure.code === "authorization_expired") {
    return showView("stale", "move-focus");
  }
  if (failure.code === "session_changed") {
    await openAuthorization(query);
    announce(message, "Entraste con otra cuenta en este navegador. Revisala y continuá.", "error");
    heading.focus();
    return;
  }
  if (failure.code === "forbidden") {
    const teams = await listTeams();
    if (!teams.ok) {
      return showDecisionFailure(teams.failure);
    }
    showTeams(teams.data);
    announce(
      message,
      "Ya no formás parte de ese equipo. Revisá con cuál querés continuar.",
      "error",
    );
    if (teams.data.length === 0) {
      heading.focus();
    }
    return;
  }
  announce(message, explain(failure), "error");
}

onSubmit({
  form,
  button: element("[data-authorize]"),
  busyLabel: "Autorizando…",
  read: readChosenTeam,
  send: (teamId) => decide({ accept: true, team_id: teamId, user_id: userId }),
});

cancel.addEventListener("click", () => {
  void whileBusy(cancel, "Cancelando…", () => decide({ accept: false }));
});

onTeamJoined(async () => {
  const teams = await listTeams();
  if (!teams.ok) {
    return showOpeningFailure(teams.failure, () => openAuthorization(query));
  }
  showTeams(teams.data);
  heading.focus();
});
