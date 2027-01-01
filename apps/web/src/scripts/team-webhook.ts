import type { Failure, Outcome } from "./outcome";
import { onSubmit, readField, whileBusy } from "./submission";
import { readWebhook, removeWebhook, saveWebhook } from "./teams";
import type { Queue, Webhook } from "./teams";
import { announce, element, silence } from "./view";

const removed: Record<Queue, string> = {
  review: "Listo. Land ya no avisa al revisor.",
  merge: "Listo. Land ya no avisa al integrador.",
};

/** Shows which site Land calls when a change enters a queue, and lets the person replace it. */
export async function openWebhook(
  root: HTMLElement,
  teamId: string,
  queue: Queue,
  onFailure: (failure: Failure, message: HTMLElement) => void,
): Promise<void> {
  const section = element(`[data-webhook="${queue}"]`, root);
  const form = element<HTMLFormElement>("form", section);
  const input = element<HTMLInputElement>("input", form);
  const message = element("[data-message]", form);
  const current = element("[data-webhook-current]", section);
  const remove = element<HTMLButtonElement>("[data-remove-webhook]", section);

  function show({ host }: Webhook): void {
    element("[data-host]", section).textContent = host;
    current.hidden = host === null;
  }

  function showFailure(failure: Failure): void {
    if (failure.code === "webhook_failed" || failure.code === "invalid_input") {
      input.ariaInvalid = "true";
    }
    onFailure(failure, message);
  }

  function showReply(reply: Outcome<Webhook>): reply is { ok: true; data: Webhook } {
    if (reply.ok) {
      show(reply.data);
    } else {
      showFailure(reply.failure);
    }
    return reply.ok;
  }

  showReply(await readWebhook(teamId, queue));

  onSubmit({
    form,
    button: element("[type=submit]", form),
    busyLabel: "Probando…",
    read: () => readField(input, message, "Escribí una dirección que empiece con https://."),
    send: async (url) => {
      const reply = await saveWebhook(teamId, queue, url);
      if (showReply(reply)) {
        form.reset();
        announce(
          message,
          `Guardada. ${reply.data.host ?? ""} recibió una llamada de prueba.`,
          "success",
        );
      }
    },
  });

  async function stopCalling(): Promise<void> {
    await whileBusy(remove, "Quitando…", async () => {
      silence(message);
      const reply = await removeWebhook(teamId, queue);
      if (!reply.ok) {
        return showFailure(reply.failure);
      }
      show({ host: null });
      announce(message, removed[queue], "success");
    });
    // The button that had the focus is gone.
    if (current.hidden && document.activeElement === document.body) {
      input.focus();
    }
  }

  // Both actions share a fieldset, so a save that is still running cannot undo a removal.
  remove.addEventListener("click", () => void stopCalling());
}
