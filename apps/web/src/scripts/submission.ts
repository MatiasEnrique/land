import { accountConfirmed } from "./session";
import { announce, silence } from "./view";

/** Disables the button, or its whole fieldset, and says what it is doing. */
export async function whileBusy(
  button: HTMLButtonElement,
  label: string,
  work: () => Promise<void>,
): Promise<void> {
  const idleLabel = button.textContent;
  button.textContent = label;
  try {
    await whileDisabled(button.closest("fieldset") ?? button, work);
  } finally {
    button.textContent = idleLabel;
  }
}

/**
 * Disables a control while the work is in flight. Browsers drop the focus of a disabled control,
 * so give it back unless the work moved it somewhere else.
 */
export async function whileDisabled(
  control: HTMLButtonElement | HTMLFieldSetElement | HTMLInputElement,
  work: () => Promise<void>,
): Promise<void> {
  const focused = document.querySelector<HTMLElement>(":focus");
  control.disabled = true;
  try {
    await accountConfirmed();
    await work();
  } finally {
    control.disabled = false;
    const lostFocus =
      document.activeElement === document.body || document.activeElement === focused;
    if (lostFocus && control.contains(focused)) {
      focused?.focus();
    }
  }
}

interface Submission<T> {
  form: HTMLFormElement;
  button: HTMLButtonElement;
  busyLabel: string;
  /** Runs before disabling the form, so it can still focus the field to correct. */
  read: () => T | null;
  send: (value: T) => Promise<void>;
}

/** A form that is visible from the start has its button disabled in the HTML until this runs. */
export function onSubmit<T>({ form, button, busyLabel, read, send }: Submission<T>): void {
  button.disabled = false;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const value = read();
    if (value !== null) {
      void whileBusy(button, busyLabel, () => send(value));
    }
  });
}

/** Reads a required field. Explains the problem next to it and returns null if it is not valid. */
export function readField(
  input: HTMLInputElement,
  message: HTMLElement,
  problem: string,
): string | null {
  const value = input.value.trim();
  const valid = value !== "" && input.validity.valid;
  input.ariaInvalid = valid ? null : "true";
  if (valid) {
    silence(message);
    return value;
  }
  announce(message, problem, "error");
  input.focus();
  return null;
}
