import { authClient } from "./auth-client";
import { askProvider, explain } from "./outcome";
import { pendingAuthorization, readSession } from "./session";
import { onSubmit, readField, whileBusy } from "./submission";
import { announce, element, showView, silence } from "./view";

type Purpose = "team" | "invite" | "connect";

const parameters = new URLSearchParams(location.search);
const authorization = pendingAuthorization();
const purpose = readPurpose();

const form = element<HTMLFormElement>("form");
const input = element<HTMLInputElement>("#email");
const formMessage = element("[data-message]", form);
const sent = element('[data-view="sent"]');
const sentMessage = element("[data-message]", sent);
const resend = element<HTMLButtonElement>("[data-resend]");

/** The page to open after signing in comes from this list, whatever the address says. */
function readPurpose(): Purpose {
  const next = parameters.get("next");
  if (authorization !== null) {
    return "connect";
  }
  return next === "invite" || next === "connect" ? next : "team";
}

async function sendLink(email: string, message: HTMLElement): Promise<boolean> {
  silence(message);
  const reply = await askProvider((options) =>
    authClient.signIn.magicLink(
      { email, callbackURL: `/${purpose}` },
      authorization === null ? options : { ...options, body: { oauth_query: authorization } },
    ),
  );
  if (!reply.ok) {
    announce(message, explain(reply.failure), "error");
  }
  return reply.ok;
}

function enterWithOpenSession(): void {
  if (authorization !== null) {
    location.replace(`/connect?${authorization}`);
  } else if (parameters.has("error")) {
    element<HTMLAnchorElement>("[data-continue]").href = `/${purpose}`;
    showView("signed-in", "move-focus");
  } else {
    location.replace(`/${purpose}`);
  }
}

for (const text of document.querySelectorAll<HTMLElement>("[data-purpose]")) {
  text.hidden = text.dataset["purpose"] !== purpose;
}

onSubmit({
  form,
  button: element("[type=submit]", form),
  busyLabel: "Enviando…",
  read: () =>
    readField(input, formMessage, "Escribí un correo válido, por ejemplo ana@equipo.com."),
  send: async (email) => {
    if (!(await sendLink(email, formMessage))) {
      return;
    }
    element("[data-sent-to]").textContent = email;
    silence(sentMessage);
    showView("sent", "move-focus");
  },
});

resend.addEventListener("click", () => {
  void whileBusy(resend, "Enviando…", async () => {
    if (await sendLink(input.value.trim(), sentMessage)) {
      announce(sentMessage, "Enviamos otro enlace. Usá el más reciente.", "success");
    }
  });
});

element("[data-change-email]").addEventListener("click", () => {
  showView("form", "keep-focus");
  input.focus();
  input.select();
});

if (parameters.has("error")) {
  announce(
    formMessage,
    "Ese enlace venció o ya se usó. Pedí otro. Si estabas conectando un cliente, volvé a empezar desde ahí.",
    "error",
  );
}

const session = await readSession();
if (session.ok && session.data !== null) {
  enterWithOpenSession();
}
