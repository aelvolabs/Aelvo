import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { AelvoError } from "../shared/errors/index.js";
import {
  createPkceAuthorizationRequest,
  OAuthPkceClient,
  type AccountRegistry,
  type OAuthPkceRequest,
  type OAuthTokenResponse,
} from "./accounts.js";
import type { ProviderOAuthConfiguration } from "./oauth-providers.js";
import { createIdTokenVerifier } from "./oauth-providers.js";
import { oauthAccessCredentialName, type OAuthTokenStore } from "./token-store.js";
import type { ProductivityAccount } from "./contracts.js";

const DEFAULT_AUTHORIZATION_TIMEOUT_MS = 5 * 60 * 1_000;
const MAX_USERINFO_BYTES = 32 * 1024;
const USERINFO_TIMEOUT_MS = 10_000;

export interface AccountConnectorOptions {
  readonly accounts: AccountRegistry;
  readonly tokens: OAuthTokenStore;
  readonly oauth: OAuthPkceClient;
  readonly fetchFn?: typeof fetch;
  readonly openBrowser?: (url: string) => void | Promise<void>;
  readonly authorizationTimeoutMs?: number;
  readonly now?: () => number;
}

export interface ConnectionResult {
  readonly account: ProductivityAccount;
  readonly identity: { readonly subject: string; readonly email?: string; readonly name?: string };
  readonly scopes: readonly string[];
  readonly connectedAt: string;
}

interface CallbackResult {
  readonly code: string;
  readonly state: string;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function constantTimeEqual(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

function defaultOpenBrowser(url: string): void {
  const platform = process.platform;
  const child =
    platform === "win32"
      ? spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" })
      : platform === "darwin"
        ? spawn("open", [url], { detached: true, stdio: "ignore" })
        : spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
  child.on("error", () => {
    // The caller still receives the authorization URL when browser launch fails.
  });
  child.unref();
}

/**
 * Completes an OAuth Authorization Code + PKCE flow on a loopback listener and
 * only registers the account once the provider identity has been established
 * from a verified id_token or a documented userinfo endpoint.
 */
export class AccountConnector {
  private readonly fetchFn: typeof fetch;
  private readonly openBrowser: (url: string) => void | Promise<void>;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(private readonly options: AccountConnectorOptions) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.openBrowser = options.openBrowser ?? defaultOpenBrowser;
    this.timeoutMs = options.authorizationTimeoutMs ?? DEFAULT_AUTHORIZATION_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Run the flow. Returns the authorization URL before awaiting the callback so
   * a desktop UI can show it, then resolves when the user completes consent.
   */
  async connect(
    configuration: ProviderOAuthConfiguration,
    hooks: {
      readonly onAuthorizationUrl?: (url: string) => void;
      readonly signal?: AbortSignal;
      readonly launchBrowser?: boolean;
    } = {},
  ): Promise<ConnectionResult> {
    const listener = await this.startCallbackListener();
    try {
      const pkce = createPkceAuthorizationRequest({
        authorizationEndpoint: configuration.authorizationEndpoint,
        clientId: configuration.clientId,
        redirectUri: listener.redirectUri,
        scopes: configuration.defaultScopes,
        expectedIssuer: configuration.issuers[0] ?? "",
        expectedAudience: configuration.clientId,
      });
      hooks.onAuthorizationUrl?.(pkce.authorizationUrl);
      if (hooks.launchBrowser !== false) {
        await this.openBrowser(pkce.authorizationUrl);
      }

      const callback = await listener.waitForCallback(pkce, {
        timeoutMs: this.timeoutMs,
        ...(hooks.signal === undefined ? {} : { signal: hooks.signal }),
      });

      const verifier = createIdTokenVerifier(configuration, { fetchFn: this.fetchFn });
      const oauth = new OAuthPkceClient(this.fetchFn, { idTokenVerifier: verifier });

      const tokens = await oauth.exchangeCode({
        pkce,
        returnedState: callback.state,
        returnedRedirectUri: listener.redirectUri,
        code: callback.code,
        tokenEndpoint: configuration.tokenEndpoint,
        clientId: configuration.clientId,
      });

      const identity = await this.resolveIdentity(configuration, tokens);
      const accountId = this.deriveAccountId(configuration, identity.subject);
      const expiresAt =
        tokens.expiresInSeconds === undefined
          ? undefined
          : new Date(this.now() + tokens.expiresInSeconds * 1_000).toISOString();

      const account = this.options.accounts.registerAccount({
        accountId,
        provider: configuration.provider,
        displayName: identity.name ?? identity.email ?? `${configuration.provider} account`,
        ...(configuration.tenantId === undefined ? {} : { tenantId: configuration.tenantId }),
        credentialRef: oauthAccessCredentialName(accountId),
        scopes: this.normalizeScopes(tokens.scope) ?? configuration.defaultScopes,
        capabilities: this.capabilitiesFor(configuration, tokens.scope),
        ...(expiresAt === undefined ? {} : { tokenExpiresAt: expiresAt }),
      });

      await this.options.tokens.save(accountId, {
        accessToken: tokens.accessToken,
        ...(tokens.refreshToken === undefined ? {} : { refreshToken: tokens.refreshToken }),
        ...(expiresAt === undefined ? {} : { accessTokenExpiresAt: expiresAt }),
      });

      return {
        account: this.options.accounts.getAccount(accountId) ?? account,
        identity,
        scopes: account.scopes,
        connectedAt: new Date(this.now()).toISOString(),
      };
    } finally {
      await listener.close();
    }
  }

  /** Revoke remotely where possible, then purge local tokens and cache. */
  async disconnect(accountId: string, options: {
    readonly revocationEndpoint?: string;
    readonly clientId?: string;
  } = {}): Promise<{ readonly revokedRemotely: boolean }> {
    let revokedRemotely = false;
    const accessToken = await this.options.tokens.accessToken(accountId).catch(() => undefined);
    if (accessToken !== undefined && options.revocationEndpoint !== undefined) {
      try {
        const result = await this.options.oauth.revokeToken({
          revocationEndpoint: options.revocationEndpoint,
          clientId: options.clientId ?? "",
          token: accessToken,
          tokenTypeHint: "access_token",
        });
        revokedRemotely = result.revoked;
      } catch {
        revokedRemotely = false;
      }
    }
    await this.options.tokens.delete(accountId);
    await this.options.accounts.revokeAccount(accountId);
    return { revokedRemotely };
  }

  private async resolveIdentity(
    configuration: ProviderOAuthConfiguration,
    tokens: OAuthTokenResponse,
  ): Promise<{ subject: string; email?: string; name?: string }> {
    const claims = tokens.idTokenClaims;
    if (claims !== undefined) {
      if (configuration.provider === "google" && claims.email !== undefined && claims.emailVerified !== true) {
        throw new AelvoError("PROVIDER_AUTH", "Google account email is not verified");
      }
      return {
        subject: claims.sub,
        ...(claims.email === undefined ? {} : { email: claims.email }),
        ...(claims.name === undefined ? {} : { name: claims.name }),
      };
    }

    // Documented provider identity endpoint, authenticated with the access token.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), USERINFO_TIMEOUT_MS);
    try {
      const response = await this.fetchFn(configuration.userInfoUrl, {
        method: "GET",
        headers: {
          authorization: `Bearer ${tokens.accessToken}`,
          accept: "application/json",
        },
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new AelvoError("PROVIDER_AUTH", `Userinfo request failed (HTTP ${response.status})`);
      }
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > MAX_USERINFO_BYTES) {
        throw new AelvoError("PROVIDER_AUTH", "Userinfo response exceeds the size limit");
      }
      const body = JSON.parse(text) as Record<string, unknown>;
      const subject = body["sub"] ?? body["id"];
      if (typeof subject !== "string" || subject.trim().length === 0) {
        throw new AelvoError("PROVIDER_AUTH", "Userinfo response did not establish an identity");
      }
      const email = body["email"];
      const name = body["name"] ?? body["displayName"];
      return {
        subject,
        ...(typeof email === "string" ? { email } : {}),
        ...(typeof name === "string" ? { name } : {}),
      };
    } catch (error) {
      if (error instanceof AelvoError) throw error;
      throw new AelvoError("PROVIDER_AUTH", "Account identity could not be established", {
        cause: error,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private deriveAccountId(
    configuration: ProviderOAuthConfiguration,
    subject: string,
  ): string {
    const issuer = configuration.issuers[0] ?? configuration.provider;
    return createHash("sha256")
      .update(`${configuration.provider}|${issuer}|${subject}`, "utf8")
      .digest("hex")
      .slice(0, 24);
  }

  private normalizeScopes(scope: string | undefined): string[] | undefined {
    if (scope === undefined) return undefined;
    const scopes = scope.split(/\s+/).map((value) => value.trim()).filter((value) => value.length > 0);
    return scopes.length === 0 ? undefined : scopes;
  }

  private capabilitiesFor(
    configuration: ProviderOAuthConfiguration,
    scope: string | undefined,
  ): string[] {
    const granted = new Set(this.normalizeScopes(scope) ?? configuration.defaultScopes);
    const capabilities: string[] = [];
    const has = (value: string): boolean => granted.has(value);
    if (configuration.provider === "google") {
      if (has("https://www.googleapis.com/auth/gmail.readonly")) capabilities.push("email.read");
      if (has("https://www.googleapis.com/auth/gmail.send")) capabilities.push("email.send");
      if (has("https://www.googleapis.com/auth/calendar.readonly")) capabilities.push("calendar.read");
      if (has("https://www.googleapis.com/auth/calendar.events")) capabilities.push("calendar.write");
      if (has("https://www.googleapis.com/auth/drive.readonly")) capabilities.push("documents.read");
      if (has("https://www.googleapis.com/auth/contacts.readonly")) capabilities.push("contacts.read");
    } else {
      if (has("Mail.Read")) capabilities.push("email.read");
      if (has("Mail.Send")) capabilities.push("email.send");
      if (has("Calendars.Read")) capabilities.push("calendar.read");
      if (has("Calendars.ReadWrite")) capabilities.push("calendar.write");
      if (has("Files.Read")) capabilities.push("documents.read");
      if (has("Contacts.Read")) capabilities.push("contacts.read");
    }
    return capabilities;
  }

  private async startCallbackListener(): Promise<{
    readonly redirectUri: string;
    readonly waitForCallback: (
      pkce: OAuthPkceRequest,
      options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
    ) => Promise<CallbackResult>;
    readonly close: () => Promise<void>;
  }> {
    let resolveCallback: ((value: CallbackResult) => void) | undefined;
    let rejectCallback: ((reason: unknown) => void) | undefined;
    const received = new Promise<CallbackResult>((resolve, reject) => {
      resolveCallback = resolve;
      rejectCallback = reject;
    });

    const server: Server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/callback") {
        response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
        return;
      }
      const error = url.searchParams.get("error");
      if (error !== null) {
        response
          .writeHead(400, { "content-type": "text/plain; charset=utf-8" })
          .end("AELVO authorization was not completed. You can close this window.");
        rejectCallback?.(new AelvoError("PROVIDER_AUTH", `Authorization failed: ${error}`));
        return;
      }
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      if (code === null || state === null) {
        response
          .writeHead(400, { "content-type": "text/plain; charset=utf-8" })
          .end("AELVO authorization response was incomplete.");
        rejectCallback?.(new AelvoError("PROVIDER_AUTH", "Authorization callback was incomplete"));
        return;
      }
      response
        .writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end(
          "<!doctype html><meta charset=\"utf-8\"><title>AELVO</title><p>Authorization received. You can close this window and return to AELVO.</p>",
        );
      resolveCallback?.({ code, state });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    if (port === 0) {
      throw new AelvoError("PROVIDER_AUTH", "Loopback callback listener did not bind a port");
    }

    return {
      redirectUri: `http://127.0.0.1:${port}/callback`,
      waitForCallback: async (pkce, options) => {
        let timer: NodeJS.Timeout | undefined;
        let abortListener: (() => void) | undefined;
        try {
          const timeout = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new AelvoError("PROVIDER_AUTH", "Authorization timed out")),
              options.timeoutMs,
            );
            timer.unref();
          });
          const aborted = new Promise<never>((_resolve, reject) => {
            if (options.signal === undefined) return;
            abortListener = () => reject(new AelvoError("PROVIDER_AUTH", "Authorization cancelled"));
            if (options.signal.aborted) abortListener();
            else options.signal.addEventListener("abort", abortListener, { once: true });
          });
          const result = await Promise.race([received, timeout, aborted]);
          if (!constantTimeEqual(result.state, pkce.state)) {
            throw new AelvoError("PROVIDER_AUTH", "Authorization state mismatch");
          }
          return result;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
          if (abortListener !== undefined) options.signal?.removeEventListener("abort", abortListener);
        }
      },
      close: async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }
}
