import { createHash, randomBytes } from "node:crypto";
import type { CredentialService } from "../security/credentials/service.js";
import { AelvoError } from "../shared/errors/index.js";
import { newId } from "../shared/ids.js";
import type { Db } from "../storage/db.js";
import type { IdTokenClaims, IdTokenVerifier } from "./oidc.js";
import type {
  AccountStatus,
  ExternalMutationCertainty,
  ExternalMutationRecord,
  ProductivityAccount,
  ProductivityProviderKind,
} from "./contracts.js";

export interface OAuthPkceRequest {
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly expectedIssuer: string;
  readonly expectedAudience?: string;
  readonly scopes: readonly string[];
}

export interface OAuthTokenResponse {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresInSeconds?: number;
  readonly scope?: string;
  /** Raw id_token; only present for OIDC scopes. Treat as untrusted until verified. */
  readonly idToken?: string;
  /** Verified claims. Present only when a verifier accepted the id_token. */
  readonly idTokenClaims?: IdTokenClaims;
}

export function createPkceAuthorizationRequest(options: {
  readonly authorizationEndpoint: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly expectedIssuer: string;
  readonly expectedAudience?: string;
}): OAuthPkceRequest {
  const redirect = new URL(options.redirectUri);
  if (redirect.hostname !== "127.0.0.1" && redirect.hostname !== "localhost") {
    throw new AelvoError("TOOL_DENIED", "Desktop OAuth redirectUri must bind to loopback only");
  }
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(24).toString("base64url");
  const nonce = randomBytes(24).toString("base64url");

  const authUrl = new URL(options.authorizationEndpoint);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", options.clientId);
  authUrl.searchParams.set("redirect_uri", options.redirectUri);
  authUrl.searchParams.set("scope", options.scopes.join(" "));
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("nonce", nonce);
  if (options.scopes.some((scope) => scope === "openid")) {
    authUrl.searchParams.set("response_mode", "query");
  }

  return {
    state,
    nonce,
    codeVerifier: verifier,
    codeChallenge: challenge,
    authorizationUrl: authUrl.toString(),
    redirectUri: options.redirectUri,
    expectedIssuer: options.expectedIssuer,
    ...(options.expectedAudience ? { expectedAudience: options.expectedAudience } : {}),
    scopes: [...options.scopes],
  };
}

export class OAuthPkceClient {
  private readonly idTokenVerifier: IdTokenVerifier | undefined;

  constructor(
    private readonly fetchFn: typeof fetch = fetch,
    options: { readonly idTokenVerifier?: IdTokenVerifier } = {},
  ) {
    this.idTokenVerifier = options.idTokenVerifier;
  }

  async exchangeCode(options: {
    readonly pkce: OAuthPkceRequest;
    readonly returnedState: string;
    readonly returnedRedirectUri: string;
    readonly code: string;
    readonly tokenEndpoint: string;
    readonly clientId: string;
  }): Promise<OAuthTokenResponse> {
    if (options.returnedState !== options.pkce.state) {
      throw new AelvoError("APPROVAL_INVALID", "OAuth state mismatch (CSRF protection)");
    }
    if (options.returnedRedirectUri !== options.pkce.redirectUri) {
      throw new AelvoError("APPROVAL_INVALID", "OAuth redirect URI mismatch");
    }

    const body = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: options.clientId,
      code: options.code,
      redirect_uri: options.pkce.redirectUri,
      code_verifier: options.pkce.codeVerifier,
    });

    const resp = await this.fetchFn(options.tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (!resp.ok) {
      throw new AelvoError("PROVIDER_AUTH", `OAuth token exchange failed (HTTP ${resp.status})`);
    }
    const json = (await resp.json()) as Record<string, unknown>;
    const issuer = typeof json["iss"] === "string" ? json["iss"] : options.pkce.expectedIssuer;
    if (issuer !== options.pkce.expectedIssuer) {
      throw new AelvoError("PROVIDER_AUTH", `OAuth issuer mismatch: expected '${options.pkce.expectedIssuer}', got '${issuer}'`);
    }
    const audience = typeof json["aud"] === "string" ? json["aud"] : options.pkce.expectedAudience;
    if (options.pkce.expectedAudience && audience !== options.pkce.expectedAudience) {
      throw new AelvoError("PROVIDER_AUTH", "OAuth token audience mismatch");
    }

    const accessToken = String(json["access_token"] ?? "");
    if (!accessToken) {
      throw new AelvoError("PROVIDER_AUTH", "OAuth response missing access_token");
    }

    const rawIdToken = typeof json["id_token"] === "string" ? json["id_token"] : undefined;
    let idTokenClaims: IdTokenClaims | undefined;
    if (rawIdToken !== undefined) {
      // An id_token is identity evidence: it is either verified against the
      // configured issuer keys, or rejected. It is never partially trusted.
      if (this.idTokenVerifier === undefined) {
        throw new AelvoError(
          "PROVIDER_AUTH",
          "Provider returned an id_token but no OIDC verifier is configured for this client",
        );
      }
      idTokenClaims = await this.idTokenVerifier.verify(rawIdToken, { nonce: options.pkce.nonce });
    }

    return {
      accessToken,
      ...(typeof json["refresh_token"] === "string" ? { refreshToken: json["refresh_token"] } : {}),
      ...(typeof json["expires_in"] === "number" ? { expiresInSeconds: json["expires_in"] } : {}),
      ...(typeof json["scope"] === "string" ? { scope: json["scope"] } : {}),
      ...(rawIdToken === undefined ? {} : { idToken: rawIdToken }),
      ...(idTokenClaims === undefined ? {} : { idTokenClaims }),
    };
  }

  /**
   * Refresh an access token. A returned refresh_token is a rotation and must
   * replace the stored one; returning it to the caller keeps secrets out of SQLite.
   */
  async refreshAccessToken(options: {
    readonly tokenEndpoint: string;
    readonly clientId: string;
    readonly refreshToken: string;
    readonly expectedIssuer?: string;
    readonly expectedAudience?: string;
  }): Promise<OAuthTokenResponse & { readonly rotatedRefreshToken?: string }> {
    if (!options.refreshToken.trim()) {
      throw new AelvoError("CREDENTIAL_INVALID", "OAuth refresh token must not be empty");
    }
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: options.clientId,
      refresh_token: options.refreshToken,
    });
    const resp = await this.fetchFn(options.tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (resp.status === 400 || resp.status === 401) {
      throw new AelvoError("PROVIDER_AUTH", `OAuth refresh rejected (HTTP ${resp.status}); re-authorization required`);
    }
    if (!resp.ok) {
      throw new AelvoError("PROVIDER_AUTH", `OAuth refresh failed (HTTP ${resp.status})`);
    }
    const json = (await resp.json()) as Record<string, unknown>;
    if (typeof json["iss"] === "string" && options.expectedIssuer && json["iss"] !== options.expectedIssuer) {
      throw new AelvoError("PROVIDER_AUTH", `OAuth refresh issuer mismatch: expected '${options.expectedIssuer}'`);
    }
    if (typeof json["aud"] === "string" && options.expectedAudience && json["aud"] !== options.expectedAudience) {
      throw new AelvoError("PROVIDER_AUTH", "OAuth refresh audience mismatch");
    }
    const accessToken = String(json["access_token"] ?? "");
    if (!accessToken) {
      throw new AelvoError("PROVIDER_AUTH", "OAuth refresh response missing access_token");
    }
    const rotated = typeof json["refresh_token"] === "string" ? json["refresh_token"] : undefined;
    return {
      accessToken,
      refreshToken: rotated ?? options.refreshToken,
      ...(rotated ? { rotatedRefreshToken: rotated } : {}),
      ...(typeof json["expires_in"] === "number" ? { expiresInSeconds: json["expires_in"] } : {}),
      ...(typeof json["scope"] === "string" ? { scope: json["scope"] } : {}),
    };
  }

  /** RFC 7009-style revocation. Never throws for an already-invalid token. */
  async revokeToken(options: {
    readonly revocationEndpoint: string;
    readonly clientId: string;
    readonly token: string;
    readonly tokenTypeHint?: "access_token" | "refresh_token";
  }): Promise<{ readonly revoked: boolean }> {
    const body = new URLSearchParams({
      client_id: options.clientId,
      token: options.token,
      ...(options.tokenTypeHint ? { token_type_hint: options.tokenTypeHint } : {}),
    });
    const resp = await this.fetchFn(options.revocationEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    return { revoked: resp.ok || resp.status === 400 };
  }
}

export class AccountRegistry {
  constructor(
    private readonly db: Db,
    private readonly credentials: CredentialService,
  ) {}

  registerAccount(input: {
    readonly accountId?: string;
    readonly provider: ProductivityProviderKind;
    readonly displayName: string;
    readonly tenantId?: string;
    readonly workspaceScope?: string;
    readonly credentialRef: string;
    readonly scopes?: readonly string[];
    readonly capabilities?: readonly string[];
    readonly tokenExpiresAt?: string;
  }): ProductivityAccount {
    const accountId = input.accountId ?? newId("acct");
    const now = new Date().toISOString();
    this.db.run(
      `INSERT INTO productivity_accounts
        (account_id, provider, display_name, tenant_id, workspace_scope, credential_ref, scopes_json, capabilities_json, status, token_expires_at, last_verified_at, config_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, 1, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET
        display_name=excluded.display_name,
        scopes_json=excluded.scopes_json,
        capabilities_json=excluded.capabilities_json,
        status='active',
        revoked_at=NULL,
        config_version=config_version+1,
        updated_at=excluded.updated_at`,
      [
        accountId,
        input.provider,
        input.displayName,
        input.tenantId ?? "personal",
        input.workspaceScope ?? "default",
        input.credentialRef,
        JSON.stringify(input.scopes ?? []),
        JSON.stringify(input.capabilities ?? []),
        input.tokenExpiresAt ?? null,
        now,
        now,
        now,
      ],
    );
    return this.getAccount(accountId)!;
  }

  getAccount(accountId: string): ProductivityAccount | undefined {
    const row = this.db.get<Record<string, unknown>>(
      `SELECT * FROM productivity_accounts WHERE account_id = ?`,
      [accountId],
    );
    return row ? this.mapRow(row) : undefined;
  }

  listAccounts(provider?: ProductivityProviderKind): ProductivityAccount[] {
    const rows = provider
      ? this.db.all<Record<string, unknown>>(
          `SELECT * FROM productivity_accounts WHERE provider = ? ORDER BY created_at ASC`,
          [provider],
        )
      : this.db.all<Record<string, unknown>>(
          `SELECT * FROM productivity_accounts ORDER BY created_at ASC`,
        );
    return rows.map((r: Record<string, unknown>) => this.mapRow(r));
  }

  assertAuthorizedAccount(accountId: string, requiredScope?: string): ProductivityAccount {
    const acct = this.getAccount(accountId);
    if (!acct) {
      throw new AelvoError("TOOL_DENIED", `Unknown productivity account '${accountId}'`);
    }
    if (acct.status !== "active" || acct.revokedAt) {
      throw new AelvoError("TOOL_DENIED", `Account '${accountId}' is ${acct.status}`);
    }
    if (acct.tokenExpiresAt && Date.parse(acct.tokenExpiresAt) <= Date.now()) {
      throw new AelvoError("PROVIDER_AUTH", `Account '${accountId}' access token is expired`);
    }
    if (requiredScope && acct.provider !== "local" && !acct.scopes.includes(requiredScope)) {
      throw new AelvoError("TOOL_DENIED", `Account '${accountId}' lacks required scope '${requiredScope}'`);
    }
    return acct;
  }

  async revokeAccount(accountId: string): Promise<void> {
    const acct = this.getAccount(accountId);
    if (!acct) return;
    const now = new Date().toISOString();
    this.db.run(
      `UPDATE productivity_accounts SET status = 'revoked', revoked_at = ?, updated_at = ?, config_version = config_version + 1 WHERE account_id = ?`,
      [now, now, accountId],
    );
    this.db.run(`DELETE FROM productivity_cache WHERE account_id = ?`, [accountId]);
    if (acct.credentialRef && acct.credentialRef !== "local") {
      await this.credentials.delete(acct.credentialRef).catch(() => {});
    }
  }

  setCache(accountId: string, provider: string, resourceType: string, key: string, payload: unknown, ttlMs = 60_000, revision?: string): void {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
    const scopedKey = `${accountId}:${provider}:${resourceType}:${key}`;
    this.db.run(
      `INSERT INTO productivity_cache (cache_key, account_id, provider, resource_type, payload_json, revision, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET payload_json=excluded.payload_json, revision=excluded.revision, expires_at=excluded.expires_at`,
      [
        scopedKey,
        accountId,
        provider,
        resourceType,
        JSON.stringify(payload),
        revision ?? null,
        expiresAt,
        now.toISOString(),
      ],
    );
  }

  getCache<T>(accountId: string, provider: string, resourceType: string, key: string): T | undefined {
    const scopedKey = `${accountId}:${provider}:${resourceType}:${key}`;
    const row = this.db.get<{ payload_json: string; expires_at: string }>(
      `SELECT payload_json, expires_at FROM productivity_cache WHERE cache_key = ? AND account_id = ?`,
      [scopedKey, accountId],
    );
    if (!row) return undefined;
    if (Date.parse(row.expires_at) <= Date.now()) {
      this.db.run(`DELETE FROM productivity_cache WHERE cache_key = ?`, [scopedKey]);
      return undefined;
    }
    return JSON.parse(row.payload_json) as T;
  }

  invalidateAccountCache(accountId: string, resourceType?: string): void {
    if (resourceType) {
      this.db.run(`DELETE FROM productivity_cache WHERE account_id = ? AND resource_type = ?`, [accountId, resourceType]);
    } else {
      this.db.run(`DELETE FROM productivity_cache WHERE account_id = ?`, [accountId]);
    }
  }

  recordMutation(input: {
    readonly mutationId?: string;
    readonly accountId: string;
    readonly operation: string;
    readonly targetHash: string;
    readonly certainty: ExternalMutationCertainty;
    readonly externalId?: string;
    readonly errorMessage?: string;
  }): ExternalMutationRecord {
    const mutationId = input.mutationId ?? newId("mut");
    const now = new Date().toISOString();
    this.db.run(
      `INSERT INTO external_mutations (mutation_id, account_id, operation, target_hash, certainty, external_id, error_message, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(mutation_id) DO UPDATE SET certainty=excluded.certainty, external_id=COALESCE(excluded.external_id, external_id), error_message=excluded.error_message, updated_at=excluded.updated_at`,
      [
        mutationId,
        input.accountId,
        input.operation,
        input.targetHash,
        input.certainty,
        input.externalId ?? null,
        input.errorMessage ?? null,
        now,
        now,
      ],
    );
    const row = this.db.get<Record<string, unknown>>(`SELECT * FROM external_mutations WHERE mutation_id = ?`, [mutationId])!;
    return {
      mutationId: String(row["mutation_id"]),
      accountId: String(row["account_id"]),
      operation: String(row["operation"]),
      targetHash: String(row["target_hash"]),
      certainty: row["certainty"] as ExternalMutationCertainty,
      ...(typeof row["external_id"] === "string" ? { externalId: row["external_id"] } : {}),
      ...(typeof row["error_message"] === "string" ? { errorMessage: row["error_message"] } : {}),
      createdAt: String(row["created_at"]),
      updatedAt: String(row["updated_at"]),
    };
  }

  findUncertainOrSucceededMutation(accountId: string, operation: string, targetHash: string): ExternalMutationRecord | undefined {
    const row = this.db.get<Record<string, unknown>>(
      `SELECT * FROM external_mutations WHERE account_id = ? AND operation = ? AND target_hash = ? AND certainty IN ('dispatched','confirmed_success','uncertain') ORDER BY updated_at DESC LIMIT 1`,
      [accountId, operation, targetHash],
    );
    if (!row) return undefined;
    return {
      mutationId: String(row["mutation_id"]),
      accountId: String(row["account_id"]),
      operation: String(row["operation"]),
      targetHash: String(row["target_hash"]),
      certainty: row["certainty"] as ExternalMutationCertainty,
      ...(typeof row["external_id"] === "string" ? { externalId: row["external_id"] } : {}),
      ...(typeof row["error_message"] === "string" ? { errorMessage: row["error_message"] } : {}),
      createdAt: String(row["created_at"]),
      updatedAt: String(row["updated_at"]),
    };
  }

  private mapRow(row: Record<string, unknown>): ProductivityAccount {
    return {
      accountId: String(row["account_id"]),
      provider: row["provider"] as ProductivityProviderKind,
      displayName: String(row["display_name"]),
      tenantId: String(row["tenant_id"]),
      workspaceScope: String(row["workspace_scope"]),
      credentialRef: String(row["credential_ref"]),
      scopes: JSON.parse(String(row["scopes_json"] ?? "[]")) as string[],
      capabilities: JSON.parse(String(row["capabilities_json"] ?? "[]")) as string[],
      status: row["status"] as AccountStatus,
      ...(typeof row["token_expires_at"] === "string" ? { tokenExpiresAt: row["token_expires_at"] } : {}),
      ...(typeof row["last_verified_at"] === "string" ? { lastVerifiedAt: row["last_verified_at"] } : {}),
      configVersion: Number(row["config_version"] ?? 1),
      ...(typeof row["revoked_at"] === "string" ? { revokedAt: row["revoked_at"] } : {}),
      createdAt: String(row["created_at"]),
      updatedAt: String(row["updated_at"]),
    };
  }
}
