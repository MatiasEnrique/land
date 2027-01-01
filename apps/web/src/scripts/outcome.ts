const publicCodes = [
  "session_required",
  "forbidden",
  "not_found",
  "already_member",
  "invitation_unavailable",
  "last_owner",
  "limit_reached",
  "session_changed",
  "invalid_input",
  "rate_limited",
  "authorization_expired",
  "webhook_failed",
] as const;

type FailureCode = (typeof publicCodes)[number] | "offline" | "unexpected";

export interface Failure {
  code: FailureCode;
  /** Seconds. Zero if the server did not say. */
  retryAfter: number;
}

export type Outcome<T> = { ok: true; data: T } | { ok: false; failure: Failure };

interface ProviderOptions {
  onError: (context: { response: Response; error: Error & { code?: unknown } }) => void;
}

interface JsonResponse<T> extends Response {
  json: () => Promise<T>;
}

/** Without a code of Land, something else answered. Its status says nothing about the account. */
function readFailure(response: Response, code: unknown): Failure {
  return {
    code: publicCodes.find((publicCode) => publicCode === code) ?? "unexpected",
    retryAfter: Number(response.headers.get("Retry-After")),
  };
}

const offline: Failure = { code: "offline", retryAfter: 0 };

/** Runs a Better Auth call. A failure throws, after `onError` if the server answered. */
export async function askProvider<T>(
  call: (options: ProviderOptions) => Promise<T>,
): Promise<Outcome<T>> {
  let failure = offline;
  try {
    const data = await call({
      onError: ({ response, error }) => {
        failure = readFailure(response, error.code);
      },
    });
    return { ok: true, data };
  } catch {
    return { ok: false, failure };
  }
}

/** Calls an endpoint of Land whose answer has no content, or whose content is read later. */
export async function requestLand(path: string, init?: RequestInit): Promise<Outcome<Response>> {
  try {
    const response = await fetch(path, init);
    if (response.ok) {
      return { ok: true, data: response };
    }
    const problem: JsonResponse<{ code?: string } | null> = response;
    const body = await problem.json().catch(() => null);
    return { ok: false, failure: readFailure(response, body?.code) };
  } catch {
    return { ok: false, failure: offline };
  }
}

/** Calls an endpoint of Land and reads the shape that the contract gives to its answer. */
export async function askLand<T>(path: string, init?: RequestInit): Promise<Outcome<T>> {
  const reply = await requestLand(path, init);
  if (!reply.ok) {
    return reply;
  }
  const response: JsonResponse<T> = reply.data;
  try {
    return { ok: true, data: await response.json() };
  } catch {
    return { ok: false, failure: offline };
  }
}

/**
 * The text a person reads. Server messages never reach the page. The server has one code for every
 * limit, so the operation says which one it can reach.
 */
export function explain({ code, retryAfter }: Failure, limit = "Llegaste a un límite."): string {
  switch (code) {
    case "forbidden":
      return "No tenés permiso para hacer esto.";
    case "already_member":
      return "Esa cuenta ya es parte del equipo.";
    case "invitation_unavailable":
      return "La invitación ya no está disponible.";
    case "last_owner":
      return "No se puede retirar al único propietario del equipo.";
    case "limit_reached":
      return limit;
    case "invalid_input":
      return "Revisá los datos y probá de nuevo.";
    case "rate_limited":
      return `Hubo demasiados intentos. ${waitingTime(retryAfter)}`;
    case "authorization_expired":
      return "La solicitud venció. Volvé a iniciar la conexión desde tu cliente.";
    case "webhook_failed":
      return "Esa dirección no aceptó la llamada de prueba, así que no la guardamos. Revisala y probá de nuevo.";
    case "offline":
      return "No pudimos comunicarnos con Land. Revisá tu conexión y probá de nuevo.";
    default:
      return "Algo salió mal. Probá de nuevo.";
  }
}

function waitingTime(seconds: number): string {
  const minutes = Math.ceil(seconds / 60);
  return `Esperá ${minutes > 1 ? `${minutes} minutos` : "un minuto"} y probá de nuevo.`;
}
