export interface Mail {
  to: string;
  subject: string;
  text: string;
}

export function signInEmail(to: string, url: string): Mail {
  return {
    to,
    subject: "Tu enlace para entrar a Land",
    text: `Abrí este enlace para entrar a Land:

${url}

Vence en 15 minutos y sirve una sola vez. Si no lo pediste, ignorá este correo.`,
  };
}

/** Send mail with the HTTP API of Resend, the only thing that Land needs from it. */
export function createMailer({ apiKey, from }: { apiKey: string; from: string }) {
  return async (mail: Mail) => {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, ...mail }),
      signal: AbortSignal.timeout(10_000),
    });
    // The body can name the recipient. The status says enough.
    await response.body?.cancel();
    if (!response.ok) {
      throw new Error("The mail provider rejected the message");
    }
  };
}

/** Anyone can create a team, so its name stays out of a mail that Land sends to a stranger. */
export function invitationEmail(to: string, inviter: string, url: string): Mail {
  return {
    to,
    subject: "Te invitaron a un equipo en Land",
    text: `${inviter} te invitó a su equipo en Land. Abrí este enlace para ver el equipo y aceptar o rechazar:

${url}

Vence en 48 horas. Si no esperabas la invitación, ignorá este correo.`,
  };
}
