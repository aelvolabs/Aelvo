import { AelvoError } from "../shared/errors/index.js";
import { IdTokenVerifier } from "./oidc.js";

/**
 * Provider-specific OAuth/OIDC endpoints.
 *
 * Endpoints are constants (or derived from a validated, configured tenant
 * identifier) so a token or callback can never redirect key retrieval to an
 * attacker-controlled location.
 */

export type OAuthProvider = "google" | "microsoft";

export interface ProviderOAuthConfiguration {
  readonly provider: OAuthProvider;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly revocationEndpoint: string;
  readonly jwksUrl: string;
  readonly issuers: readonly string[];
  readonly userInfoUrl: string;
  readonly clientId: string;
  readonly defaultScopes: readonly string[];
  readonly tenantId?: string;
}

export const GOOGLE_SCOPES = {
  openid: "openid",
  email: "email",
  profile: "profile",
  gmailReadonly: "https://www.googleapis.com/auth/gmail.readonly",
  gmailCompose: "https://www.googleapis.com/auth/gmail.compose",
  gmailSend: "https://www.googleapis.com/auth/gmail.send",
  gmailModify: "https://www.googleapis.com/auth/gmail.modify",
  calendarReadonly: "https://www.googleapis.com/auth/calendar.readonly",
  calendarEvents: "https://www.googleapis.com/auth/calendar.events",
  driveReadonly: "https://www.googleapis.com/auth/drive.readonly",
  contactsReadonly: "https://www.googleapis.com/auth/contacts.readonly",
} as const;

export const MICROSOFT_SCOPES = {
  openid: "openid",
  profile: "profile",
  email: "email",
  offlineAccess: "offline_access",
  userRead: "User.Read",
  mailRead: "Mail.Read",
  mailSend: "Mail.Send",
  mailReadWrite: "Mail.ReadWrite",
  calendarsRead: "Calendars.Read",
  calendarsReadWrite: "Calendars.ReadWrite",
  filesRead: "Files.Read",
  contactsRead: "Contacts.Read",
} as const;

export function googleOAuthConfiguration(options: {
  readonly clientId: string;
  readonly scopes?: readonly string[];
}): ProviderOAuthConfiguration {
  if (options.clientId.trim().length === 0) {
    throw new AelvoError("CONFIG_INVALID", "Google OAuth requires a client id");
  }
  return {
    provider: "google",
    authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenEndpoint: "https://oauth2.googleapis.com/token",
    revocationEndpoint: "https://oauth2.googleapis.com/revoke",
    jwksUrl: "https://www.googleapis.com/oauth2/v3/certs",
    issuers: ["https://accounts.google.com", "accounts.google.com"],
    userInfoUrl: "https://openidconnect.googleapis.com/v1/userinfo",
    clientId: options.clientId,
    defaultScopes: options.scopes ?? [
      GOOGLE_SCOPES.openid,
      GOOGLE_SCOPES.email,
      GOOGLE_SCOPES.profile,
      GOOGLE_SCOPES.gmailReadonly,
      GOOGLE_SCOPES.calendarReadonly,
      GOOGLE_SCOPES.driveReadonly,
      GOOGLE_SCOPES.contactsReadonly,
    ],
  };
}

const TENANT_ID_PATTERN = /^[a-z0-9][a-z0-9.-]{0,252}$/i;

function normalizeMicrosoftTenant(tenantId: string): string {
  const tenant = tenantId.trim();
  if (!TENANT_ID_PATTERN.test(tenant)) {
    throw new AelvoError("CONFIG_INVALID", "Microsoft tenant id is not a valid identifier");
  }
  if (["common", "organizations", "consumers"].includes(tenant.toLowerCase())) {
    // Multi-tenant endpoints cannot be pinned to a trusted issuer, so identity
    // evidence could not be validated. Require an explicit tenant instead.
    throw new AelvoError(
      "CONFIG_INVALID",
      "Microsoft OAuth requires an explicit tenant id (common/organizations/consumers are rejected)",
    );
  }
  return tenant;
}

export function microsoftOAuthConfiguration(options: {
  readonly clientId: string;
  readonly tenantId: string;
  readonly scopes?: readonly string[];
}): ProviderOAuthConfiguration {
  if (options.clientId.trim().length === 0) {
    throw new AelvoError("CONFIG_INVALID", "Microsoft OAuth requires a client id");
  }
  const tenant = normalizeMicrosoftTenant(options.tenantId);
  return {
    provider: "microsoft",
    authorizationEndpoint: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
    tokenEndpoint: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
    revocationEndpoint: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/logout`,
    jwksUrl: `https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`,
    issuers: [
      `https://login.microsoftonline.com/${tenant}/v2.0`,
      `https://sts.windows.net/${tenant}/`,
    ],
    userInfoUrl: "https://graph.microsoft.com/oidc/userinfo",
    clientId: options.clientId,
    tenantId: tenant,
    defaultScopes: options.scopes ?? [
      MICROSOFT_SCOPES.openid,
      MICROSOFT_SCOPES.profile,
      MICROSOFT_SCOPES.email,
      MICROSOFT_SCOPES.offlineAccess,
      MICROSOFT_SCOPES.userRead,
      MICROSOFT_SCOPES.mailRead,
      MICROSOFT_SCOPES.calendarsRead,
      MICROSOFT_SCOPES.filesRead,
    ],
  };
}

/** Build the verifier that pins this provider's issuer keys and audience. */
export function createIdTokenVerifier(
  configuration: ProviderOAuthConfiguration,
  options: { readonly fetchFn?: typeof fetch } = {},
): IdTokenVerifier {
  return new IdTokenVerifier({
    jwksUrl: configuration.jwksUrl,
    issuers: configuration.issuers,
    audience: configuration.clientId,
    clientId: configuration.clientId,
    ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
  });
}
