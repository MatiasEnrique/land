import { mcp, requireMcpAuth } from "@better-auth/mcp";
import { createResourceServerChallenge, verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { APIError, isAPIError } from "better-auth/api";
import { jwt } from "better-auth/plugins/jwt";
import { magicLink } from "better-auth/plugins/magic-link";
import { organization } from "better-auth/plugins/organization";
import { CamelCasePlugin, Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";
import { errorResponse } from "../http";
import type { AccessClaims } from "./actor";
import { activateConnection } from "./connection";
import { cancelInvitation, clearInvitations } from "./invitation";
import { invitationEmail, signInEmail } from "./mail";
import type { Mail } from "./mail";
import { hasMember } from "./membership";
import { readSigningKeys } from "./signing-keys";
import type { SigningKey } from "./signing-keys";

export interface IdentityConfig {
  database: D1Database;
  /** Fixed origin of the installation, without a trailing slash. */
  origin: string;
  secret: string;
  sendMail: (mail: Mail) => Promise<void>;
  /** Called when the provider fails. The error can hold private data: never log it. */
  onError?: (error?: unknown) => void;
}

const MAGIC_LINK_SECONDS = 15 * 60;
const INVITATION_SECONDS = 48 * 60 * 60;
const TEAMS_PER_USER = 50;

function commonOptions({ database, origin, secret, onError }: IdentityConfig) {
  return {
    baseURL: origin,
    basePath: "/api/auth",
    secret,
    database: {
      db: new Kysely({ dialect: new D1Dialect({ database }), plugins: [new CamelCasePlugin()] }),
      type: "sqlite",
    },
    // Land applies its own limits, shared between instances, before calling the provider.
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
    advanced: {
      ipAddress: { disableIpTracking: true },
      // It would read the structure of every table in each request, one trip to D1 per table. The
      // tests compare the migrations with what the provider expects.
      database: { validateSchema: false },
    },
    logger: { level: "error", log: () => onError?.() },
    // Without `throw` the provider prints the exception, which can hold data of the request.
    onAPIError: { throw: true, errorURL: `${origin}/connect` },
  } as const;
}

/**
 * The provider of this request. `approvedConnection` is the connection that the user has just
 * accepted. Without it every authorization stops at `/connect` to ask for a team.
 */
export function createProvider(config: IdentityConfig, approvedConnection?: string) {
  const { database, origin, sendMail } = config;
  return betterAuth({
    ...commonOptions(config),
    plugins: [
      magicLink({
        expiresIn: MAGIC_LINK_SECONDS,
        storeToken: "hashed",
        sendMagicLink: ({ email, url }) => sendMail(signInEmail(email, url)),
      }),
      organization({
        schema: {
          organization: {
            additionalFields: {
              policy: { type: ["squash", "preserve"], required: true, defaultValue: "squash" },
            },
          },
        },
        organizationLimit: TEAMS_PER_USER,
        invitationExpiresIn: INVITATION_SECONDS,
        cancelPendingInvitationsOnReInvite: true,
        requireEmailVerificationOnInvitation: true,
        disableOrganizationDeletion: true,
        organizationHooks: {
          beforeCreateInvitation: async ({ invitation }) => {
            await clearInvitations(database, invitation.organizationId, invitation.email);
          },
          // The provider hides a failure of its own email callback. This one reaches the user.
          afterCreateInvitation: ({ invitation, inviter }) =>
            sendMail(
              invitationEmail(
                invitation.email,
                inviter.email,
                `${origin}/api/invitations/${invitation.id}`,
              ),
            ),
          beforeCancelInvitation: async ({ invitation }) => {
            if (!(await cancelInvitation(database, invitation.id))) {
              throw new APIError("BAD_REQUEST", { code: "INVITATION_NOT_FOUND" });
            }
          },
          beforeAcceptInvitation: async ({ invitation, user }) => {
            if (await hasMember(database, invitation.organizationId, { user_id: user.id })) {
              await cancelInvitation(database, invitation.id);
              throw new APIError("BAD_REQUEST", {
                code: "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION",
              });
            }
          },
        },
      }),
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        resource: mcpResource(origin),
        // Every instance is created for one request, so the row is checked once per isolate.
        resourceSeedScope: "process",
        loginPage: "/sign-in",
        consentPage: "/connect",
        postLogin: {
          page: "/connect",
          shouldRedirect: () => approvedConnection === undefined,
          consentReferenceId: () => {
            if (approvedConnection === undefined) {
              throw new APIError("BAD_REQUEST", { error: "access_denied" });
            }
            return approvedConnection;
          },
        },
        // One scope: without it the connection would end with the web session.
        scopes: ["offline_access"],
        grantTypes: ["authorization_code", "refresh_token"],
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        advertisedMetadata: { token_endpoint_auth_methods_supported: ["none"] },
        customAccessTokenClaims: async ({ referenceId }) => {
          if (referenceId === undefined || !(await activateConnection(database, referenceId))) {
            throw new APIError("BAD_REQUEST", {
              error: "invalid_grant",
              error_description: "the connection is no longer authorized",
            });
          }
          return { grant_id: referenceId };
        },
      }),
    ],
  });
}

export function mcpResource(origin: string) {
  return `${origin}/mcp`;
}

export type Identity = ReturnType<typeof createIdentity>;

/** What Land uses from the provider. The rest of the Worker does not know its types. */
export function createIdentity(config: IdentityConfig) {
  const resource = mcpResource(config.origin);
  let created: ReturnType<typeof createProvider> | undefined;
  /**
   * Created on first use. It starts reading D1 at once, and a request that already answered
   * must not leave that work unfinished.
   */
  const provider = () => (created ??= createProvider(config));
  return {
    /** Serve a route of the provider or its discovery documents. */
    async handle(request: Request) {
      try {
        return await provider().handler(request);
      } catch (error) {
        config.onError?.(error);
        return errorResponse("temporarily_unavailable");
      }
    },

    /** The verified user of the browser session. */
    async getUser(headers: Headers) {
      const session = await provider().api.getSession({ headers });
      if (session === null || !session.user.emailVerified) {
        return null;
      }
      return { userId: session.user.id, email: session.user.email };
    },

    /** Whether the user of the session can invite to a team and remove its members. */
    async managesTeam(headers: Headers, teamId: string) {
      try {
        const { success } = await provider().api.hasPermission({
          headers,
          body: {
            organizationId: teamId,
            permissions: { invitation: ["create"], member: ["delete"] },
          },
        });
        return success;
      } catch (error) {
        if (isAPIError(error)) {
          return false;
        }
        throw error;
      }
    },

    /** Whether the provider signed this authorization request and it is still valid. */
    verifyAuthorization: (query: string) => verifyOAuthQueryParams(query, config.secret),

    /** Accept the request for a connection, or reject it. Return where the browser continues. */
    async decideAuthorization(headers: Headers, query: string, connectionId: string | null) {
      const { url } = await createProvider(config, connectionId ?? undefined).api.oauth2Consent({
        headers: new Headers(headers),
        body: { accept: connectionId !== null, oauth_query: query },
      });
      return url;
    },

    /**
     * Verify the bearer token for the MCP resource. A failure answers 401 with a challenge.
     * Agents poll this route, and it only needs the signing keys. Creating the rest of the
     * provider would take almost half of the CPU time of each call.
     */
    authenticate(request: Request, next: (claims: AccessClaims) => Promise<Response>) {
      const keys = jwt({
        adapter: {
          getJwks: ({ context }) =>
            readSigningKeys(config.database, request, () =>
              context.adapter.findMany<SigningKey>({ model: "jwks" }),
            ),
        },
      });
      return requireMcpAuth(
        betterAuth({ ...commonOptions(config), plugins: [keys] }),
        (_request, { sub, azp, grant_id: grantId }) =>
          typeof sub === "string" && typeof azp === "string" && typeof grantId === "string"
            ? next({ userId: sub, clientId: azp, grantId })
            : Promise.resolve(challenge(resource)),
        { resource },
      )(request);
    },

    /** The 401 of a token whose connection was revoked. */
    challenge: () => challenge(resource),
  };
}

function challenge(resource: string) {
  const error = createResourceServerChallenge(
    new APIError("UNAUTHORIZED", { error: "invalid_token" }),
    resource,
  );
  return Response.json({ code: "unauthorized" }, { status: 401, headers: error?.headers ?? {} });
}
