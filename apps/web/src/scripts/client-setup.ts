import { showAccount } from "./account";
import { openConnections, readConnections } from "./connections";
import { requireSession } from "./session";
import { element, showView } from "./view";

const mcpUrl = `${location.origin}/mcp`;

export async function openSetup(): Promise<void> {
  const connections = readConnections();
  const session = await requireSession(openSetup);
  if (session === null) {
    return;
  }
  showAccount(element("[data-account]"), session.email);
  for (const block of document.querySelectorAll<HTMLElement>(".copy")) {
    setUpCopy(block);
  }
  setUpTabs(element("[role=tablist]"));
  showView("setup", "keep-focus");
  await openConnections(connections);
}

function setUpCopy(block: HTMLElement): void {
  const code = element("[data-copy-text]", block);
  const button = element<HTMLButtonElement>("[data-copy]", block);
  const status = element("[data-copy-status]");
  const text = (code.dataset["copyText"] ?? "").replace("$URL", mcpUrl);
  code.textContent = text;

  const confirm = (label: string, announcement: string): void => {
    button.textContent = label;
    status.textContent = announcement;
    setTimeout(() => {
      button.textContent = "Copiar";
      status.textContent = "";
    }, 2500);
  };
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(text);
      confirm("Copiado", "Copiado al portapapeles.");
    } catch {
      getSelection()?.selectAllChildren(code);
      confirm("Seleccionado", "No pudimos copiarlo. Quedó seleccionado para copiarlo a mano.");
    }
  };
}

/** Left and right move between clients. Tab goes from the chosen client to its instructions. */
function setUpTabs(list: HTMLElement): void {
  const tabs = [...list.querySelectorAll<HTMLButtonElement>("[role=tab]")];
  const select = (chosen: HTMLButtonElement): void => {
    for (const tab of tabs) {
      tab.ariaSelected = String(tab === chosen);
      tab.tabIndex = tab === chosen ? 0 : -1;
      element(`#${tab.getAttribute("aria-controls")}`).hidden = tab !== chosen;
    }
  };
  for (const [index, tab] of tabs.entries()) {
    tab.onclick = () => select(tab);
    tab.onkeydown = ({ key }) => {
      const step = key === "ArrowRight" ? 1 : key === "ArrowLeft" ? -1 : 0;
      const next = step === 0 ? undefined : tabs.at((index + step) % tabs.length);
      if (next === undefined) {
        return;
      }
      select(next);
      next.focus();
    };
  }
}
