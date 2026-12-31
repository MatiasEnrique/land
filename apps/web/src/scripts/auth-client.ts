import { createAuthClient } from "better-auth/client";
import { magicLinkClient, organizationClient } from "better-auth/client/plugins";

export const authClient = createAuthClient({
  // The provider client follows any URL in a response. Here only the pages decide where to go.
  disableDefaultFetchPlugins: true,
  fetchOptions: { throw: true },
  plugins: [
    magicLinkClient(),
    organizationClient({
      schema: {
        organization: {
          additionalFields: { policy: { type: ["squash", "preserve"], required: true } },
        },
      },
    }),
  ],
});
