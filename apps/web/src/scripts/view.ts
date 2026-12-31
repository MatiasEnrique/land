export function element<T extends HTMLElement>(selector: string, root: ParentNode = document): T {
  const found = root.querySelector<T>(selector);
  if (found === null) {
    throw new Error(`Missing element: ${selector}`);
  }
  return found;
}

export function fromTemplate(name: string): HTMLElement {
  const template = element<HTMLTemplateElement>(`template[data-template="${name}"]`);
  return element("*", document.importNode(template.content, true));
}

/** Shows one state of the page. Move the focus only after an action of the person. */
export function showView(name: string, focus: "keep-focus" | "move-focus"): void {
  for (const view of document.querySelectorAll<HTMLElement>("[data-view]")) {
    view.hidden = view.dataset["view"] !== name;
    if (!view.hidden && focus === "move-focus") {
      view.querySelector<HTMLElement>("h1")?.focus();
    }
  }
}

export function announce(target: HTMLElement, text: string, tone: "success" | "error"): void {
  target.ariaLive = tone === "error" ? "assertive" : "polite";
  target.dataset["tone"] = tone;
  target.textContent = text;
}

export function silence(target: HTMLElement): void {
  target.textContent = "";
}

/** Removes the account data from the document, not only from sight. */
export function clearPrivateData(): void {
  for (const node of document.querySelectorAll("[data-private]")) {
    node.replaceChildren();
  }
}

const dateFormat = new Intl.DateTimeFormat("es-AR", {
  dateStyle: "medium",
  timeStyle: "short",
  hourCycle: "h23",
});

export function readableDate(value: Date | string): string {
  return dateFormat.format(new Date(value));
}
