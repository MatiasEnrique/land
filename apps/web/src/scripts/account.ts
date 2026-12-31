import { signOut } from "./session";
import { whileBusy } from "./submission";
import { element } from "./view";

/** Shows whose session is open and the way to close it. */
export function showAccount(account: HTMLElement, email: string): void {
  const button = element<HTMLButtonElement>("[data-sign-out]", account);
  element("[data-account-email]", account).textContent = email;
  button.onclick = () => {
    void whileBusy(button, "Cerrando…", () => signOut(element("[data-notice]")));
  };
  account.hidden = false;
}
