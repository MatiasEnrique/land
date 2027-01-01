import type { Failure } from "./outcome";
import { whileDisabled } from "./submission";
import { readReviewedMembers, reviewMember } from "./teams";
import type { Member } from "./teams";
import { announce, element, fromTemplate, silence } from "./view";

/**
 * Lets the administration choose whose changes are reviewed. Returns the function that shows the
 * members, to call it again when they change.
 */
export function openReviews(
  root: HTMLElement,
  teamId: string,
  onFailure: (failure: Failure, message: HTMLElement) => void,
): (members: Array<Member>) => void {
  const section = element("[data-reviews]", root);
  const message = element("[data-message]", section);
  const list = element("[data-reviewed-members]", section);
  /** By user. They stay when the members are read again, so a change on its way is not lost. */
  const options = new Map<string, HTMLElement>();
  /** Null until the server answers. Nobody can change what the page does not know yet. */
  let reviewed: Set<string> | null = null;

  function show(members: Array<Member>): void {
    const present = new Set(members.map((member) => member.userId));
    for (const [userId, option] of options) {
      if (!present.has(userId)) {
        option.remove();
        options.delete(userId);
      }
    }
    for (const member of members) {
      if (!options.has(member.userId)) {
        const option = renderMember(member);
        options.set(member.userId, option);
        list.append(option);
      }
    }
  }

  function showChoice(input: HTMLInputElement, userId: string): void {
    input.checked = reviewed?.has(userId) ?? false;
    input.disabled = reviewed === null;
  }

  function renderMember(member: Member): HTMLElement {
    const option = fromTemplate("reviewed-member");
    const input = element<HTMLInputElement>("input", option);
    element("[data-email]", option).textContent = member.email;
    showChoice(input, member.userId);
    input.addEventListener("change", () => void save(member, input));
    return option;
  }

  async function save(member: Member, input: HTMLInputElement): Promise<void> {
    const wanted = input.checked;
    await whileDisabled(input, async () => {
      silence(message);
      const reply = await reviewMember(teamId, member.userId, wanted);
      if (!reply.ok) {
        input.checked = !wanted;
        return onFailure(reply.failure, message);
      }
      if (wanted) {
        reviewed?.add(member.userId);
      } else {
        reviewed?.delete(member.userId);
      }
      const result = wanted ? "pasan por revisión" : "van directo a la integración";
      announce(message, `Los próximos cambios de ${member.email} ${result}.`, "success");
    });
  }

  async function load(): Promise<void> {
    const reply = await readReviewedMembers(teamId);
    if (reply.ok) {
      reviewed = new Set(reply.data);
      for (const [userId, option] of options) {
        showChoice(element("input", option), userId);
      }
    } else {
      onFailure(reply.failure, message);
    }
  }

  void load();
  return show;
}
