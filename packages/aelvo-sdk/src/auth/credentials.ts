import { inspect } from "node:util";
import type {
  CredentialContext,
  CredentialResolver,
  CredentialRotationListener,
  ResolvedCredential,
} from "../contracts/auth.js";
import { AuthenticationError } from "../errors/sdk-error.js";

/**
 * Validates that a resolved credential has non-empty secret material and is not expired.
 * Returns extra secret strings for error redaction without duplicating long-lived copies.
 */
export function extractCredentialSecrets(cred: ResolvedCredential | undefined): string[] {
  if (cred === undefined) return [];
  switch (cred.kind) {
    case "api_key":
      return [cred.apiKey];
    case "bearer_token":
      return [cred.token];
    case "oauth_token":
      return [cred.accessToken];
    case "custom_headers":
      return Object.values(cred.headers);
    case "signed_request":
    case "none":
      return [];
    case "aws_sigv4":
      return [
        cred.accessKeyId,
        cred.secretAccessKey,
        ...(cred.sessionToken === undefined ? [] : [cred.sessionToken]),
      ];
  }
}

export function isCredentialExpired(cred: ResolvedCredential, nowMs = Date.now()): boolean {
  if (cred.kind === "none") return false;
  return cred.expiresAtMs !== undefined && cred.expiresAtMs <= nowMs;
}

export function assertValidCredential(
  cred: ResolvedCredential | undefined,
  providerId: string,
  requireAuth: boolean,
): ResolvedCredential {
  if (cred === undefined) {
    if (!requireAuth) return { kind: "none" };
    throw new AuthenticationError(`No credentials resolved for provider "${providerId}"`, {
      providerId,
      stage: "auth",
    });
  }
  if (cred.kind === "none") {
    if (requireAuth) {
      throw new AuthenticationError(`Provider "${providerId}" requires authentication`, {
        providerId,
        stage: "auth",
      });
    }
    return cred;
  }
  if (isCredentialExpired(cred)) {
    throw new AuthenticationError(`Resolved credential for "${providerId}" is expired`, {
      providerId,
      stage: "auth",
    });
  }
  if (cred.kind === "api_key" && cred.apiKey.trim().length === 0) {
    throw new AuthenticationError(`Empty API key for "${providerId}"`, { providerId, stage: "auth" });
  }
  if (cred.kind === "bearer_token" && cred.token.trim().length === 0) {
    throw new AuthenticationError(`Empty bearer token for "${providerId}"`, { providerId, stage: "auth" });
  }
  if (cred.kind === "oauth_token" && cred.accessToken.trim().length === 0) {
    throw new AuthenticationError(`Empty OAuth token for "${providerId}"`, { providerId, stage: "auth" });
  }
  if (
    cred.kind === "aws_sigv4" &&
    (cred.accessKeyId.trim().length === 0 || cred.secretAccessKey.trim().length === 0)
  ) {
    throw new AuthenticationError(`Empty AWS SigV4 credentials for "${providerId}"`, {
      providerId,
      stage: "auth",
    });
  }
  return cred;
}

/**
 * Explicit in-memory resolver with rotation/invalidation support and redacted
 * debug/JSON serialization so secrets never leak during inspection.
 */
export class ExplicitCredentialResolver implements CredentialResolver {
  private readonly store = new Map<string, ResolvedCredential>();
  private readonly listeners = new Set<CredentialRotationListener>();

  constructor(initial: Readonly<Record<string, ResolvedCredential>> = {}) {
    for (const [providerId, cred] of Object.entries(initial)) {
      this.store.set(providerId, cred);
    }
  }

  async resolve(context: CredentialContext): Promise<ResolvedCredential | undefined> {
    const current = this.store.get(context.providerId);
    if (current !== undefined && isCredentialExpired(current)) {
      this.store.delete(context.providerId);
      return undefined;
    }
    return current;
  }

  async set(providerId: string, credential: ResolvedCredential): Promise<void> {
    this.store.set(providerId, credential);
    for (const listener of this.listeners) {
      await listener(providerId);
    }
  }

  async invalidate(providerId: string): Promise<void> {
    this.store.delete(providerId);
    for (const listener of this.listeners) {
      await listener(providerId);
    }
  }

  onRotate(listener: CredentialRotationListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  toJSON(): Record<string, unknown> {
    return {
      providers: [...this.store.keys()],
      secretValues: "[REDACTED]",
    };
  }

  [inspect.custom](): string {
    return `ExplicitCredentialResolver(providers=[${[...this.store.keys()].join(", ")}])`;
  }
}
