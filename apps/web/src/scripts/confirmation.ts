import { element } from "./view";

interface Question {
  title: string;
  text: string;
  accept: string;
}

/** Asks in the dialog of the page. Escape and "Cancelar" mean no. The focus returns by itself. */
export function confirmAction({ title, text, accept }: Question): Promise<boolean> {
  const dialog = element<HTMLDialogElement>("[data-confirm]");
  const acceptButton = element<HTMLButtonElement>("[data-accept]", dialog);
  element("#confirm-title", dialog).textContent = title;
  element("#confirm-text", dialog).textContent = text;
  acceptButton.textContent = accept;
  acceptButton.onclick = () => dialog.close("accept");
  element<HTMLButtonElement>("[data-cancel]", dialog).onclick = () => dialog.close("cancel");
  dialog.returnValue = "cancel";
  dialog.showModal();
  return new Promise((resolve) => {
    // The event arrives late. If the dialog was opened again meanwhile, it belongs to the last question.
    dialog.onclose = () => {
      if (!dialog.open) {
        resolve(dialog.returnValue === "accept");
      }
    };
  });
}
