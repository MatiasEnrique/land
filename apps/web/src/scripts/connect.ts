import { openAuthorization } from "./authorization";
import { openSetup } from "./client-setup";
import { pendingAuthorization } from "./session";
import { showView } from "./view";

const authorization = pendingAuthorization();

if (authorization !== null) {
  void openAuthorization(authorization);
} else if (new URLSearchParams(location.search).has("error")) {
  // The authorization failed before the consent. The code in the address is not for the person.
  showView("stale", "keep-focus");
} else {
  void openSetup();
}
