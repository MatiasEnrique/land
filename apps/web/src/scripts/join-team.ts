import { explain } from "./outcome";
import type { Failure } from "./outcome";
import { showExpiredSession } from "./session";
import { onSubmit, readField, whileBusy } from "./submission";
import { acceptInvitation, createTeam, MEMBER_LIMIT, readInvitation, TEAM_LIMIT } from "./teams";
import { announce, element, silence } from "./view";

const form = element<HTMLFormElement>("[data-create-team]");
const nameInput = element<HTMLInputElement>("#team-name", form);
const formMessage = element("[data-message]", form);
const invitationBox = element("[data-received-invitation]");
const invitationMessage = element("[data-message]", invitationBox);

function showFailure(failure: Failure, message: HTMLElement, limit: string): void {
  if (failure.code === "session_required") {
    showExpiredSession();
  } else {
    announce(message, explain(failure, limit), "error");
  }
}

/** Prepares the two ways into a team: creating it or accepting a waiting invitation. */
export function onTeamJoined(open: (teamId: string) => Promise<void>): void {
  onSubmit({
    form,
    button: element("[type=submit]", form),
    busyLabel: "Creando…",
    read: () => readField(nameInput, formMessage, "Escribí un nombre de hasta 80 caracteres."),
    send: async (name) => {
      const reply = await createTeam(name);
      if (!reply.ok) {
        return showFailure(reply.failure, formMessage, TEAM_LIMIT);
      }
      form.reset();
      await open(reply.data.id);
    },
  });

  const accept = element<HTMLButtonElement>("[data-accept-received]", invitationBox);
  accept.addEventListener("click", () => {
    void whileBusy(accept, "Aceptando…", async () => {
      silence(invitationMessage);
      const reply = await acceptInvitation(accept.value);
      if (!reply.ok) {
        return showFailure(reply.failure, invitationMessage, MEMBER_LIMIT);
      }
      invitationBox.hidden = true;
      await open(reply.data);
    });
  });
}

/** The invitation is a shortcut. If there is none or it cannot be read, the form is enough. */
export async function offerReceivedInvitation(): Promise<void> {
  const reply = await readInvitation();
  invitationBox.hidden = !reply.ok;
  if (!reply.ok) {
    return;
  }
  element("[data-invitation-team]", invitationBox).textContent = reply.data.team_name;
  element<HTMLButtonElement>("[data-accept-received]", invitationBox).value = reply.data.id;
}
