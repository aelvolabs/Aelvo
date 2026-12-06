import type { CredentialService } from "../security/credentials/service.js";
import { AelvoError, isAelvoError } from "../shared/errors/index.js";
import { nowIso } from "../shared/ids.js";
import type { Db } from "../storage/db.js";
import type { OAuthPkceClient } from "./accounts.js";

/**
 * OAuth token persistence for connected accounts.
 *
 * Guarantees:
 *  - secrets live only in the OS-backed CredentialService (never SQLite),
 *  - refresh operations for one account are serialized,
 *  - rotated refresh tokens are persisted before the new access token is used,
 *  - a revoked account can never be resurrected by an in-flight rotation,
 *  - a credential-store write failure leaves the previous refresh token intact
 *    and marks the account as requiring re-authorization instead of silently
 *    pretending rotation succeeded.
 */

export interface StoredTokenSet {
  readonly accountId: string;
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly accessTokenExpiresAt?: string;
}

export interface RotationResult extends StoredTokenSet {
  readonly rotated: boolean;
  readonly generation: number;
}

interface AccountRow {
  account_id: string;
  provider: string;
  credential_ref: string;
  status: string;
  revoked_at: string | null;
  token_expires_at: string | null;
  rotation_generation: number;
  rotation_required: number;
}

const NAME_PREFIX = "oauth";
const TOKEN_HINT_TTL_MS = 30_000;

function safeNamePart(value: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 40);
  return normalized.length === 0 ? "account" : normalized;
}

/** Stable credential names; exported so the connector stores the same ref. */
export function oauthAccessCredentialName(accountId: string): string {
  return `${NAME_PREFIX}.${safeNamePart(accountId)}.access`;
}

export function oauthRefreshCredentialName(accountId: string): string {
  return `${NAME_PREFIX}.${safeNamePart(accountId)}.refresh`;
}

/** Serialize work per account without blocking unrelated accounts. */
class KeyedQueue {
  private readonly tails = new Map<string, Promise<unknown>>();

  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.tails.set(
      key,
      next.catch(() => undefined),
    );
    try {
      return await next;
    } finally {
      if (this.tails.get(key) === next) this.tails.delete(key);
    }
  }
}

export interface OAuthRefreshConfiguration {
  readonly tokenEndpoint: string;
  readonly clientId: string;
  readonly issuer: string;
}

export class OAuthTokenStore {
  private readonly queue = new KeyedQueue();
  private readonly generations = new Map<string, number>();
  private readonly cache = new Map<string, { value: StoredTokenSet; expiresAt: number }>();

  constructor(
    private readonly db: Db,
    private readonly credentials: CredentialService,
    private readonly oauth: OAuthPkceClient,
    private readonly resolveConfiguration: (
      accountId: string,
      provider: string,
    ) => OAuthRefreshConfiguration | undefined = () => undefined,
  ) {}

  private accessName(accountId: string): string {
    return oauthAccessCredentialName(accountId);
  }

  private refreshName(accountId: string): string {
    return oauthRefreshCredentialName(accountId);
  }

  private requireAccount(accountId: string): AccountRow {
    const row = this.db.get<AccountRow>(
      `SELECT account_id, provider, credential_ref, status, revoked_at, token_expires_at,
              rotation_generation, rotation_required
       FROM productivity_accounts WHERE account_id = ?`,
      [accountId],
    );
    if (!row) {
      throw new AelvoError("TOOL_NOT_FOUND", `Unknown productivity account '${accountId}'`);
    }
    return row;
  }

  private assertActive(row: AccountRow): void {
    if (row.status !== "active" || row.revoked_at !== null) {
      throw new AelvoError("TOOL_DENIED", `Account '${row.account_id}' is ${row.status}`);
    }
  }

  /** Persist an initial token set after a successful authorization flow. */
  async save(accountId: string, tokens: {
    readonly accessToken: string;
    readonly refreshToken?: string;
    readonly accessTokenExpiresAt?: string;
  }): Promise<void> {
    await this.queue.run(accountId, async () => {
      const row = this.requireAccount(accountId);
      this.assertActive(row);
      const generation = (this.generations.get(accountId) ?? row.rotation_generation) + 1;
      await this.credentials.set(this.accessName(accountId), tokens.accessToken, {
        credentialType: "oauth_token",
        label: `${accountId} access token`,
        ...(tokens.accessTokenExpiresAt === undefined
          ? {}
          : { expiresAt: tokens.accessTokenExpiresAt }),
      });
      if (tokens.refreshToken !== undefined) {
        await this.credentials.set(this.refreshName(accountId), tokens.refreshToken, {
          credentialType: "refresh_token",
          label: `${accountId} refresh token`,
        });
      }
      this.generations.set(accountId, generation);
      this.db.run(
        `UPDATE productivity_accounts
         SET credential_ref = ?, token_expires_at = ?, rotation_generation = ?, rotation_required = 0,
             status = 'active', updated_at = ?
         WHERE account_id = ?`,
        [
          this.accessName(accountId),
          tokens.accessTokenExpiresAt ?? null,
          generation,
          nowIso(),
          accountId,
        ],
      );
      this.cache.delete(accountId);
    });
  }

  /** Non-secret token presence/expiry snapshot for UI and diagnostics. */
  inspect(accountId: string): {
    readonly accessTokenPresent: boolean;
    readonly refreshTokenPresent: boolean;
    readonly accessTokenExpiresAt?: string;
    readonly rotationRequired: boolean;
  } {
    const row = this.requireAccount(accountId);
    return {
      accessTokenPresent: this.credentials.metadata(this.accessName(accountId)) !== undefined,
      refreshTokenPresent: this.credentials.metadata(this.refreshName(accountId)) !== undefined,
      ...(row.token_expires_at === null ? {} : { accessTokenExpiresAt: row.token_expires_at }),
      rotationRequired: row.rotation_required === 1,
    };
  }

  async accessToken(accountId: string): Promise<string> {
    const cached = this.cache.get(accountId);
    if (cached !== undefined && cached.expiresAt > Date.now()) return cached.value.accessToken;
    const token = await this.credentials.find(this.accessName(accountId));
    if (token !== undefined) return token;
    const row = this.requireAccount(accountId);
    throw new AelvoError("PROVIDER_AUTH", `No access token stored for account '${row.account_id}'`);
  }

  /**
   * Refresh with rotation. Always serialized per account; a new refresh token
   * is written to secure storage before the access token is replaced.
   */
  async refresh(accountId: string): Promise<RotationResult> {
    return this.queue.run(accountId, async () => {
      const row = this.requireAccount(accountId);
      this.assertActive(row);
      if (row.rotation_required === 1) {
        throw new AelvoError(
          "PROVIDER_AUTH",
          `Account '${accountId}' requires re-authorization after a previous rotation failure`,
        );
      }
      const refreshToken = await this.credentials.find(this.refreshName(accountId));
      if (refreshToken === undefined) {
        throw new AelvoError("PROVIDER_AUTH", `No refresh token stored for account '${accountId}'`);
      }

      const configuration = this.resolveConfiguration(accountId, row.provider);
      if (configuration === undefined) {
        throw new AelvoError(
          "PROVIDER_AUTH",
          `OAuth provider configuration is not available for account '${accountId}'; reconnect the account`,
        );
      }

      const generation = (this.generations.get(accountId) ?? row.rotation_generation) + 1;
      const response = await this.oauth.refreshAccessToken({
        tokenEndpoint: configuration.tokenEndpoint,
        clientId: configuration.clientId,
        refreshToken,
        expectedIssuer: configuration.issuer,
        expectedAudience: configuration.clientId,
      });

      // Re-check after the network call: a revoke may have happened while the
      // request was in flight.
      const current = this.requireAccount(accountId);
      this.assertActive(current);
      if ((this.generations.get(accountId) ?? 0) > generation) {
        throw new AelvoError("PROVIDER_AUTH", "Stale refresh result discarded");
      }

      const expiresAt =
        response.expiresInSeconds === undefined
          ? undefined
          : new Date(Date.now() + response.expiresInSeconds * 1_000).toISOString();

      const rotatedRefresh = response.rotatedRefreshToken;
      if (rotatedRefresh !== undefined) {
        try {
          await this.credentials.set(this.refreshName(accountId), rotatedRefresh, {
            credentialType: "refresh_token",
            label: `${accountId} refresh token`,
          });
        } catch (error) {
          // The previous refresh token is still valid in secure storage; keep it
          // and stop using this account until the user re-authorizes.
          this.markRotationRequired(accountId);
          throw new AelvoError(
            "PROVIDER_AUTH",
            "Rotated refresh token could not be persisted; account requires re-authorization",
            { cause: error },
          );
        }
      }

      try {
        await this.credentials.set(this.accessName(accountId), response.accessToken, {
          credentialType: "oauth_token",
          label: `${accountId} access token`,
          ...(expiresAt === undefined ? {} : { expiresAt }),
        });
      } catch (error) {
        // The rotated refresh token is already stored; advance the generation
        // so restart recovery and future refreshes reconcile with the newer token.
        if (rotatedRefresh !== undefined) {
          this.generations.set(accountId, generation);
          this.cache.delete(accountId);
          this.db.run(
            `UPDATE productivity_accounts
             SET rotation_generation = ?, updated_at = ?
             WHERE account_id = ? AND status = 'active'`,
            [generation, nowIso(), accountId],
          );
        }
        throw new AelvoError("CREDENTIAL_STORE_UNAVAILABLE", "Access token could not be persisted", {
          cause: error,
        });
      }

      this.generations.set(accountId, generation);
      this.db.run(
        `UPDATE productivity_accounts
         SET token_expires_at = ?, rotation_generation = ?, updated_at = ?
         WHERE account_id = ? AND status = 'active'`,
        [expiresAt ?? null, generation, nowIso(), accountId],
      );
      const result: StoredTokenSet = {
        accountId,
        accessToken: response.accessToken,
        refreshToken: rotatedRefresh ?? refreshToken,
        ...(expiresAt === undefined ? {} : { accessTokenExpiresAt: expiresAt }),
      };
      this.cache.set(accountId, { value: result, expiresAt: Date.now() + TOKEN_HINT_TTL_MS });
      return { ...result, rotated: rotatedRefresh !== undefined, generation };
    });
  }

  /** Delete tokens for an account; safe to call twice. */
  async delete(accountId: string): Promise<void> {
    await this.queue.run(accountId, async () => {
      this.generations.set(accountId, (this.generations.get(accountId) ?? 0) + 1);
      this.cache.delete(accountId);
      for (const name of [this.accessName(accountId), this.refreshName(accountId)]) {
        try {
          await this.credentials.delete(name);
        } catch {
          // Deletion is idempotent for the caller; the account is already
          // revoked and must not be usable either way.
        }
      }
    });
  }

  /** Called on startup: never silently continue with an unusable token set. */
  recoverAfterRestart(): { readonly accounts: number; readonly requiringReauthorization: number } {
    const rows = this.db.all<AccountRow>(
      `SELECT account_id, provider, credential_ref, status, revoked_at, token_expires_at,
              rotation_generation, rotation_required
       FROM productivity_accounts WHERE status = 'active' AND rotation_required = 1`,
    );
    let requiringReauthorization = 0;
    for (const row of rows) {
      const expired =
        row.token_expires_at !== null && Date.parse(row.token_expires_at) <= Date.now();
      if (expired) {
        this.db.run(
          `UPDATE productivity_accounts SET status = 'expired', updated_at = ? WHERE account_id = ?`,
          [nowIso(), row.account_id],
        );
      }
      requiringReauthorization += 1;
    }
    return { accounts: rows.length, requiringReauthorization };
  }

  private markRotationRequired(accountId: string): void {
    this.db.run(
      `UPDATE productivity_accounts SET rotation_required = 1, updated_at = ? WHERE account_id = ?`,
      [nowIso(), accountId],
    );
    this.cache.delete(accountId);
  }
}

export function isTokenStoreError(error: unknown): boolean {
  return (
    isAelvoError(error) &&
    (error.code === "PROVIDER_AUTH" || error.code === "CREDENTIAL_STORE_UNAVAILABLE")
  );
}
