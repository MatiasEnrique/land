import { authClient } from "./auth-client";
import { askLand, askProvider, requestLand } from "./outcome";
import type { Outcome } from "./outcome";

export type Policy = "squash" | "preserve";

export interface Team {
  id: string;
  name: string;
}

export interface Member {
  id: string;
  userId: string;
  role: string;
  email: string;
}

export interface PendingInvitation {
  id: string;
  email: string;
  expiresAt: Date;
}

export interface TeamDetail extends Team {
  policy: Policy;
  members: Array<Member>;
  invitations: Array<PendingInvitation>;
}

export interface ReceivedInvitation {
  id: string;
  team_name: string;
  email: string;
  expires_at: string;
}

/** Each queue has its own agent waiting for it, and its own address. */
export type Queue = "review" | "merge";

export interface Webhook {
  /** The server never sends the rest of the address. */
  host: string | null;
}

export const TEAM_LIMIT = "Llegaste al límite de equipos por persona.";
export const MEMBER_LIMIT =
  "El equipo llegó a su límite de miembros. Pedile a quien lo administra que haga lugar.";
export const INVITATION_LIMIT =
  "El equipo llegó a su límite de invitaciones pendientes. Revocá alguna para enviar otra.";

export async function listTeams(): Promise<Outcome<Array<Team>>> {
  const reply = await askProvider((fetchOptions) => authClient.organization.list({ fetchOptions }));
  return reply.ok ? { ok: true, data: reply.data.map(({ id, name }) => ({ id, name })) } : reply;
}

export async function createTeam(name: string): Promise<Outcome<Team>> {
  const reply = await askProvider((fetchOptions) =>
    // The types ask for a slug and a policy. The server ignores them and sets its own.
    authClient.organization.create({ name, slug: "auto", policy: "squash", fetchOptions }),
  );
  return reply.ok ? { ok: true, data: { id: reply.data.id, name: reply.data.name } } : reply;
}

export async function loadTeam(teamId: string): Promise<Outcome<TeamDetail>> {
  const reply = await askProvider((fetchOptions) =>
    authClient.organization.getFullOrganization({
      query: { organizationId: teamId },
      fetchOptions,
    }),
  );
  if (!reply.ok) {
    return reply;
  }
  const { id, name, policy, members, invitations } = reply.data;
  return {
    ok: true,
    data: {
      id,
      name,
      policy,
      members: members.map((member) => ({
        id: member.id,
        userId: member.userId,
        role: member.role,
        email: member.user.email,
      })),
      invitations: invitations
        .filter(({ status, expiresAt }) => status === "pending" && new Date(expiresAt) > new Date())
        .map((invitation) => ({
          id: invitation.id,
          email: invitation.email,
          expiresAt: new Date(invitation.expiresAt),
        })),
    },
  };
}

export function selectTeam(teamId: string): Promise<Outcome<unknown>> {
  return askProvider((fetchOptions) =>
    authClient.organization.setActive({ organizationId: teamId, fetchOptions }),
  );
}

export function inviteMember(teamId: string, email: string): Promise<Outcome<unknown>> {
  return askProvider((fetchOptions) =>
    authClient.organization.inviteMember({
      email,
      role: "member",
      organizationId: teamId,
      fetchOptions,
    }),
  );
}

export function revokeInvitation(invitationId: string): Promise<Outcome<unknown>> {
  return askProvider((fetchOptions) =>
    authClient.organization.cancelInvitation({ invitationId, fetchOptions }),
  );
}

export function removeMember(teamId: string, memberId: string): Promise<Outcome<unknown>> {
  return askProvider((fetchOptions) =>
    authClient.organization.removeMember({
      memberIdOrEmail: memberId,
      organizationId: teamId,
      fetchOptions,
    }),
  );
}

/** Returns the policy that the server stored. */
export async function savePolicy(teamId: string, policy: Policy): Promise<Outcome<Policy>> {
  const reply = await askProvider((fetchOptions) =>
    authClient.organization.update({ organizationId: teamId, data: { policy }, fetchOptions }),
  );
  return reply.ok ? { ok: true, data: reply.data.policy } : reply;
}

const teamPath = (teamId: string): string => `/api/teams/${encodeURIComponent(teamId)}`;
const webhookPath = (teamId: string, queue: Queue): string =>
  `${teamPath(teamId)}/webhooks/${queue}`;

export function readWebhook(teamId: string, queue: Queue): Promise<Outcome<Webhook>> {
  return askLand<Webhook>(webhookPath(teamId, queue));
}

export function saveWebhook(teamId: string, queue: Queue, url: string): Promise<Outcome<Webhook>> {
  const body = JSON.stringify({ url });
  return askLand<Webhook>(webhookPath(teamId, queue), { method: "PUT", body });
}

export function removeWebhook(teamId: string, queue: Queue): Promise<Outcome<unknown>> {
  return requestLand(webhookPath(teamId, queue), { method: "DELETE" });
}

/** Returns the users whose changes the team reviews. */
export async function readReviewedMembers(teamId: string): Promise<Outcome<Array<string>>> {
  const reply = await askLand<{ user_ids: Array<string> }>(`${teamPath(teamId)}/reviewed-members`);
  return reply.ok ? { ok: true, data: reply.data.user_ids } : reply;
}

export function reviewMember(
  teamId: string,
  userId: string,
  reviewed: boolean,
): Promise<Outcome<unknown>> {
  return requestLand(`${teamPath(teamId)}/reviewed-members/${encodeURIComponent(userId)}`, {
    method: reviewed ? "PUT" : "DELETE",
  });
}

export function readInvitation(): Promise<Outcome<ReceivedInvitation>> {
  return askLand<ReceivedInvitation>("/api/invitation");
}

/** Returns the ID of the team that the person joined. */
export async function acceptInvitation(invitationId: string): Promise<Outcome<string>> {
  const reply = await askProvider((fetchOptions) =>
    authClient.organization.acceptInvitation({ invitationId, fetchOptions }),
  );
  return reply.ok ? { ok: true, data: reply.data.invitation.organizationId } : reply;
}

export function rejectInvitation(invitationId: string): Promise<Outcome<unknown>> {
  return askProvider((fetchOptions) =>
    authClient.organization.rejectInvitation({ invitationId, fetchOptions }),
  );
}
