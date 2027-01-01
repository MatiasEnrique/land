import { confirmAction } from "./confirmation";
import { explain } from "./outcome";
import type { Failure } from "./outcome";
import { onSubmit, readField, whileBusy } from "./submission";
import { openReviews } from "./team-reviews";
import { openWebhook } from "./team-webhook";
import {
  INVITATION_LIMIT,
  inviteMember,
  loadTeam,
  removeMember,
  revokeInvitation,
  savePolicy,
} from "./teams";
import type { Member, PendingInvitation, Policy, TeamDetail } from "./teams";
import { announce, element, fromTemplate, readableDate, silence } from "./view";

interface TeamPage {
  isCurrent: () => boolean;
  /** The team can no longer be shown: no access, no session or no answer when reading it again. */
  onUnavailable: (failure: Failure) => void;
}

const roleNames = new Map([
  ["owner", "Propietario"],
  ["admin", "Administrador"],
]);

const policyNames: Record<Policy, string> = {
  squash: "un commit por implementación",
  preserve: "conservar los commits",
};

/** Builds the page of one team. A late answer for it ends in nodes that left the document. */
export function renderTeam(team: TeamDetail, userId: string, page: TeamPage): HTMLElement {
  const root = fromTemplate("team");
  const role = team.members.find((member) => member.userId === userId)?.role;
  const administers = role === "owner" || role === "admin";
  const membersMessage = element("[data-members-message]", root);
  const inviteForm = element<HTMLFormElement>("[data-invite]", root);
  const inviteInput = element<HTMLInputElement>("#invite-email", inviteForm);
  const inviteMessage = element("[data-message]", inviteForm);
  const showReviewed = administers ? openReviews(root, team.id, showFailure) : undefined;
  let latestReading = 0;

  function showFailure(failure: Failure, message: HTMLElement): void {
    if (!page.isCurrent()) {
      return;
    }
    if (failure.code === "session_required" || failure.code === "forbidden") {
      page.onUnavailable(failure);
    } else {
      announce(message, explain(failure, INVITATION_LIMIT), "error");
    }
  }

  /** Returns false if the team could not be read again or is no longer on the page. */
  async function refresh(): Promise<boolean> {
    latestReading += 1;
    const reading = latestReading;
    const reply = await loadTeam(team.id);
    if (!page.isCurrent()) {
      return false;
    }
    if (reading !== latestReading) {
      // A newer answer is on its way and has the same changes.
      return true;
    }
    if (reply.ok) {
      renderPeople(reply.data);
    } else {
      page.onUnavailable(reply.failure);
    }
    return reply.ok;
  }

  function renderPeople({ members, invitations }: TeamDetail): void {
    const [owner, ...otherOwners] = members.filter((member) => member.role === "owner");
    const lastOwner = otherOwners.length === 0 ? owner : undefined;
    const memberRows = members.map((member) =>
      renderMember(member, member === lastOwner, members.length === 1),
    );
    element("[data-members]", root).replaceChildren(...memberRows);
    element("[data-invitations]", root).replaceChildren(...invitations.map(renderInvitation));
    element("[data-no-invitations]", root).hidden = invitations.length > 0;
    showReviewed?.(members);
  }

  function renderMember(member: Member, isLastOwner: boolean, isAlone: boolean): HTMLElement {
    const row = fromTemplate("member");
    const remove = element<HTMLButtonElement>("[data-remove]", row);
    const notes = [
      member.userId === userId ? "Vos" : "",
      administers && isLastOwner && !isAlone ? "No se puede retirar al único propietario" : "",
    ].filter((note) => note !== "");
    element("[data-email]", row).textContent = member.email;
    element("[data-role]", row).textContent = roleNames.get(member.role) ?? "Miembro";
    element("[data-note]", row).textContent = notes.map((note) => ` · ${note}`).join("");
    remove.hidden = !administers || isLastOwner;
    remove.ariaLabel = `Retirar a ${member.email}`;
    remove.addEventListener("click", () => void confirmRemoval(member, remove));
    return row;
  }

  async function confirmRemoval(member: Member, button: HTMLButtonElement): Promise<void> {
    const confirmed = await confirmAction({
      title: `¿Retirar a ${member.email}?`,
      text: "Pierde el acceso al equipo y se desconectan sus clientes MCP. El trabajo que encoló sigue en la cola.",
      accept: "Retirar",
    });
    if (!confirmed) {
      return;
    }
    await whileBusy(button, "Retirando…", async () => {
      silence(membersMessage);
      const reply = await removeMember(team.id, member.id);
      if (!reply.ok && reply.failure.code !== "not_found") {
        return showFailure(reply.failure, membersMessage);
      }
      if (!(await refresh())) {
        return;
      }
      const result = reply.ok
        ? `Retiraste a ${member.email}.`
        : `${member.email} ya no estaba en el equipo.`;
      announce(membersMessage, result, "success");
      element("#members-title", root).focus();
    });
  }

  function renderInvitation(invitation: PendingInvitation): HTMLElement {
    const row = fromTemplate("invitation");
    const revoke = element<HTMLButtonElement>("[data-revoke]", row);
    element("[data-email]", row).textContent = invitation.email;
    element("[data-expires-at]", row).textContent = readableDate(invitation.expiresAt);
    revoke.ariaLabel = `Revocar la invitación de ${invitation.email}`;
    revoke.addEventListener("click", () => {
      void whileBusy(revoke, "Revocando…", async () => {
        silence(inviteMessage);
        const reply = await revokeInvitation(invitation.id);
        if (!reply.ok && reply.failure.code !== "invitation_unavailable") {
          return showFailure(reply.failure, inviteMessage);
        }
        if (!(await refresh())) {
          return;
        }
        const result = reply.ok
          ? `Revocaste la invitación de ${invitation.email}.`
          : `La invitación de ${invitation.email} ya no estaba pendiente.`;
        announce(inviteMessage, result, "success");
        element("#invitations-title", root).focus();
      });
    });
    return row;
  }

  onSubmit({
    form: inviteForm,
    button: element("[type=submit]", inviteForm),
    busyLabel: "Invitando…",
    read: () => readField(inviteInput, inviteMessage, "Escribí un correo válido."),
    send: async (email) => {
      const reply = await inviteMember(team.id, email);
      if (!reply.ok) {
        return showFailure(reply.failure, inviteMessage);
      }
      if (await refresh()) {
        inviteForm.reset();
        announce(inviteMessage, `Enviamos la invitación a ${email}.`, "success");
      }
    },
  });

  function renderPolicy(): void {
    const form = element<HTMLFormElement>("[data-policy-form]", root);
    const message = element("[data-message]", form);
    const text = element("[data-policy-text]", root);
    const choose = (policy: Policy): void => {
      element<HTMLInputElement>(`[value="${policy}"]`, form).checked = true;
    };
    form.hidden = !administers;
    text.hidden = administers;
    for (const option of text.querySelectorAll<HTMLElement>("[data-policy]")) {
      option.hidden = option.dataset["policy"] !== team.policy;
    }
    choose(team.policy);
    onSubmit<Policy>({
      form,
      button: element("[type=submit]", form),
      busyLabel: "Guardando…",
      read: () =>
        element<HTMLInputElement>('[value="preserve"]', form).checked ? "preserve" : "squash",
      send: async (policy) => {
        silence(message);
        const reply = await savePolicy(team.id, policy);
        if (!reply.ok) {
          return showFailure(reply.failure, message);
        }
        choose(reply.data);
        announce(message, `Política guardada: ${policyNames[reply.data]}.`, "success");
      },
    });
  }

  renderPeople(team);
  renderPolicy();
  for (const section of root.querySelectorAll<HTMLElement>("[data-administration]")) {
    section.hidden = !administers;
  }
  if (administers) {
    void openWebhook(root, team.id, "review", showFailure);
    void openWebhook(root, team.id, "merge", showFailure);
  }
  return root;
}
