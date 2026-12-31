import { showAccount } from "./account";
import { explain } from "./outcome";
import type { Failure } from "./outcome";
import { confirmAccount, requireSession, showExpiredSession, showProblem } from "./session";
import { whileBusy } from "./submission";
import { acceptInvitation, MEMBER_LIMIT, readInvitation, rejectInvitation } from "./teams";
import type { ReceivedInvitation } from "./teams";
import { announce, element, readableDate, showView, silence } from "./view";

const message = element('[data-view="invitation"] [data-message]');
const accept = element<HTMLButtonElement>("[data-accept-invitation]");
const reject = element<HTMLButtonElement>("[data-reject-invitation]");

async function openInvitation(): Promise<void> {
  const [session, reply] = await Promise.all([requireSession(openInvitation), readInvitation()]);
  if (session === null) {
    return;
  }
  showAccount(element("[data-identity]"), session.email);
  if (reply.ok) {
    showInvitation(reply.data);
  } else if (reply.failure.code === "invitation_unavailable") {
    showView("unavailable", "keep-focus");
  } else {
    showProblem(reply.failure, openInvitation);
  }
}

function showInvitation(invitation: ReceivedInvitation): void {
  element("[data-team-name]").textContent = invitation.team_name;
  element("[data-recipient]").textContent = invitation.email;
  element("[data-expires-at]").textContent = readableDate(invitation.expires_at);
  accept.onclick = () => void whileBusy(accept, "Aceptando…", () => join(invitation.id));
  reject.onclick = () => void whileBusy(reject, "Rechazando…", () => decline(invitation.id));
  showView("invitation", "keep-focus");
}

async function join(invitationId: string): Promise<void> {
  silence(message);
  const reply = await acceptInvitation(invitationId);
  // The person may already be in the team. The next page is the same.
  if (!reply.ok && reply.failure.code !== "already_member") {
    return showFailure(reply.failure);
  }
  showView("loading", "keep-focus");
  location.assign("/team");
}

async function decline(invitationId: string): Promise<void> {
  silence(message);
  const reply = await rejectInvitation(invitationId);
  if (!reply.ok) {
    return showFailure(reply.failure);
  }
  showView("rejected", "move-focus");
}

async function showFailure(failure: Failure): Promise<void> {
  if (failure.code === "session_required") {
    showExpiredSession();
  } else if (failure.code === "invitation_unavailable") {
    // It is also the answer for any account that did not receive it.
    await confirmAccount();
    showView("unavailable", "move-focus");
  } else {
    announce(message, explain(failure, MEMBER_LIMIT), "error");
  }
}

void openInvitation();
