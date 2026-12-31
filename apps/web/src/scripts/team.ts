import { showAccount } from "./account";
import { offerReceivedInvitation, onTeamJoined } from "./join-team";
import { explain } from "./outcome";
import type { Failure } from "./outcome";
import { confirmAccount, requireSession, showExpiredSession, showProblem } from "./session";
import type { Session } from "./session";
import { renderTeam } from "./team-detail";
import { listTeams, loadTeam, selectTeam } from "./teams";
import type { Team } from "./teams";
import { announce, clearPrivateData, element, fromTemplate, showView, silence } from "./view";

const notice = element("[data-notice]");
const detail = element("[data-detail]");
const teamName = element("[data-team-name]");
const switcher = element("[data-switcher]");
const select = element<HTMLSelectElement>("#team");
const cancelCreation = element<HTMLButtonElement>("[data-cancel-creation]");

/** Each opening of a team is a new object. Only answers for the latest one reach the page. */
interface Opening {
  teamId: string;
}

let session: Session;
let teams: Array<Team> = [];
let current: Opening | null = null;
/** The team that the session opens next time. Creating or joining one also changes it. */
let remembered: string | null = null;
let selection: Promise<unknown> = Promise.resolve();

async function openPage(): Promise<void> {
  const [opened, reply] = await Promise.all([requireSession(openPage), listTeams()]);
  if (opened === null) {
    return;
  }
  session = opened;
  remembered = session.activeTeamId;
  showAccount(element("[data-account]"), session.email);
  if (!reply.ok) {
    return showProblem(reply.failure, openPage);
  }
  teams = reply.data;
  const [first, ...others] = teams;
  const active = teams.find(({ id }) => id === session.activeTeamId);
  if (first === undefined) {
    showCreation("keep-focus");
  } else if (others.length === 0) {
    await openTeam(first.id, "keep-focus");
  } else if (active !== undefined) {
    await openTeam(active.id, "keep-focus");
  } else {
    showChoices("keep-focus");
  }
}

function showCreation(focus: "keep-focus" | "move-focus"): void {
  current = null;
  cancelCreation.hidden = teams.length === 0;
  void offerReceivedInvitation();
  showView("create", focus);
}

function showChoices(focus: "keep-focus" | "move-focus"): void {
  current = null;
  const choices = teams.map((team) => {
    const choice = fromTemplate("choice");
    element("bdi", choice).textContent = team.name;
    element("button", choice).addEventListener("click", () => {
      void openTeam(team.id, "move-focus");
    });
    return choice;
  });
  element("[data-choices]").replaceChildren(...choices);
  showView("choose", focus);
}

async function openTeam(teamId: string, focus: "keep-focus" | "move-focus"): Promise<void> {
  const opening = { teamId };
  current = opening;
  silence(notice);
  teamName.textContent = teams.find(({ id }) => id === teamId)?.name ?? "";
  switcher.hidden = teams.length < 2;
  select.replaceChildren(
    ...teams.map(({ id, name }) => new Option(name, id, false, id === teamId)),
  );
  detail.replaceChildren(fromTemplate("team-loading"));
  showView("team", focus);
  rememberSelection(opening);

  const reply = await loadTeam(teamId);
  if (current !== opening) {
    return;
  }
  if (!reply.ok) {
    return showTeamFailure(opening, reply.failure);
  }
  teamName.textContent = reply.data.name;
  const content = renderTeam(reply.data, session.userId, {
    isCurrent: () => current === opening,
    onUnavailable: (failure) => showTeamFailure(opening, failure),
  });
  detail.replaceChildren(content);
}

/** One at a time, so that the session keeps the last choice when someone changes quickly. */
function rememberSelection(opening: Opening): void {
  selection = selection.then(async () => {
    if (current !== opening || remembered === opening.teamId) {
      return;
    }
    const reply = await selectTeam(opening.teamId);
    remembered = reply.ok ? opening.teamId : null;
  });
}

function showTeamFailure(opening: Opening, failure: Failure): void {
  if (current !== opening) {
    return;
  }
  if (failure.code === "session_required") {
    return showExpiredSession();
  }
  if (failure.code === "forbidden") {
    return void leaveTeam(opening.teamId);
  }
  const problem = fromTemplate("team-problem");
  element("[data-reason]", problem).textContent = explain(failure);
  element("[data-retry-team]", problem).addEventListener("click", () => {
    void openTeam(opening.teamId, "move-focus");
  });
  detail.replaceChildren(problem);
}

/** Someone changed the access while the page was open. Forget the team and start from the list. */
async function leaveTeam(teamId: string): Promise<void> {
  await confirmAccount();
  current = null;
  remembered = null;
  clearPrivateData();
  showAccount(element("[data-account]"), session.email);
  showView("loading", "keep-focus");
  const reply = await listTeams();
  if (!reply.ok) {
    return showProblem(reply.failure, openPage);
  }
  teams = reply.data;
  const stillMember = teams.some(({ id }) => id === teamId);
  announce(
    notice,
    stillMember
      ? "Cambió tu acceso a ese equipo. Abrilo de nuevo para continuar."
      : "Ya no formás parte de ese equipo.",
    "error",
  );
  if (teams.length === 0) {
    showCreation("move-focus");
  } else {
    showChoices("move-focus");
  }
}

onTeamJoined(async (teamId) => {
  const reply = await listTeams();
  if (!reply.ok) {
    return showProblem(reply.failure, openPage);
  }
  teams = reply.data;
  remembered = teamId;
  await openTeam(teamId, "move-focus");
});

select.addEventListener("change", () => void openTeam(select.value, "keep-focus"));

element("[data-create-another]").addEventListener("click", () => {
  const previous = current;
  showCreation("move-focus");
  cancelCreation.onclick = () => {
    if (previous !== null) {
      void openTeam(previous.teamId, "move-focus");
    }
  };
});

void openPage();
