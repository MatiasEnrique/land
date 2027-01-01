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
  let shown: Array<Member> = [];
  /** Null until the server answers. Nobody can change what the page does not know yet. */
  let reviewed: Set<string> | null = null;

  function render(): void {
    element("[data-reviewed-members]", section).replaceChildren(...shown.map(renderMember));
  }

  function renderMember(member: Member): HTMLElement {
    const option = fromTemplate("reviewed-member");
    const input = element<HTMLInputElement>("input", option);
    element("[data-email]", option).textContent = member.email;
    input.checked = reviewed?.has(member.userId) ?? false;
    input.disabled = reviewed === null;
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
    // The list was drawn again while the answer was on its way.
    if (!input.isConnected) {
      render();
    }
  }

  async function load(): Promise<void> {
    const reply = await readReviewedMembers(teamId);
    if (reply.ok) {
      reviewed = new Set(reply.data);
      render();
    } else {
      onFailure(reply.failure, message);
    }
  }

  void load();
  return (members) => {
    shown = members;
    render();
  };
}
