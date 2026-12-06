import { constants, createPublicKey, verify as verifySignature, type KeyObject } from "node:crypto";
import { AelvoError } from "../shared/errors/index.js";

/**
 * OIDC id_token verification.
 *
 * Identity evidence is only trustworthy when the signature is checked against
 * keys fetched from an issuer-controlled, configured endpoint. This module
 * therefore:
 *  - never derives a key location from the token (`jku`/`jwk`/`x5u` are rejected),
 *  - only accepts an explicit algorithm allowlist (never `none`),
 *  - keeps a bounded, TTL-limited JWKS cache with a minimum refetch interval,
 *  - re-fetches at most once for an unknown `kid` so normal key rotation works,
 *  - bounds token size, response size, and every network call by a deadline.
 *
 * It deliberately uses `node:crypto` rather than implementing signature
 * primitives by hand.
 */

export type IdTokenAlgorithm = "RS256" | "RS384" | "RS512" | "PS256" | "PS384" | "PS512" | "ES256";

const DEFAULT_ALGORITHMS: readonly IdTokenAlgorithm[] = ["RS256", "PS256", "ES256"];
const DEFAULT_CACHE_TTL_MS = 60 * 60 * 1_000;
const DEFAULT_MIN_REFETCH_MS = 5 * 60 * 1_000;
const DEFAULT_CLOCK_SKEW_SECONDS = 60;
const DEFAULT_MAX_TOKEN_BYTES = 16 * 1024;
const DEFAULT_MAX_JWKS_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_JWKS_KEYS = 32;

export interface IdTokenClaims {
  readonly iss: string;
  readonly sub: string;
  readonly aud: readonly string[];
  readonly azp?: string;
  readonly exp: number;
  readonly iat: number;
  readonly nbf?: number;
  readonly nonce?: string;
  readonly email?: string;
  readonly emailVerified?: boolean;
  readonly name?: string;
  readonly tid?: string;
}

export interface JsonWebKeySet {
  readonly keys: readonly Record<string, unknown>[];
}

export interface IdTokenVerifierOptions {
  /** Issuer-controlled JWKS endpoint. Never taken from a token header. */
  readonly jwksUrl: string;
  /** Exact issuers accepted for this verifier (no prefix matching). */
  readonly issuers: readonly string[];
  /** Expected `aud` value (the OAuth client id). */
  readonly audience: string;
  readonly clientId?: string;
  readonly algorithms?: readonly IdTokenAlgorithm[];
  readonly fetchFn?: typeof fetch;
  readonly cacheTtlMs?: number;
  readonly minRefetchIntervalMs?: number;
  readonly clockSkewSeconds?: number;
  readonly maxTokenBytes?: number;
  readonly maxJwksBytes?: number;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

interface CachedJwks {
  readonly keys: readonly Record<string, unknown>[];
  readonly fetchedAt: number;
}

interface ParsedHeader {
  readonly alg: string;
  readonly kid?: string;
}

function base64UrlDecode(segment: string): Buffer {
  if (!/^[A-Za-z0-9_-]*$/.test(segment)) {
    throw new AelvoError("PROVIDER_AUTH", "Malformed id_token segment encoding");
  }
  return Buffer.from(segment, "base64url");
}

function decodeJsonSegment(segment: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(base64UrlDecode(segment).toString("utf8"));
  } catch (error) {
    throw new AelvoError("PROVIDER_AUTH", `id_token ${label} is not valid JSON`, { cause: error });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AelvoError("PROVIDER_AUTH", `id_token ${label} is not a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function hashFor(alg: IdTokenAlgorithm): { hash: string; padding?: number; saltLength?: number; dsaEncoding?: "ieee-p1363" } {
  switch (alg) {
    case "RS256":
      return { hash: "sha256" };
    case "RS384":
      return { hash: "sha384" };
    case "RS512":
      return { hash: "sha512" };
    case "PS256":
      return { hash: "sha256", padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 };
    case "PS384":
      return { hash: "sha384", padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 48 };
    case "PS512":
      return { hash: "sha512", padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 64 };
    case "ES256":
      // JWS carries raw R||S, not DER.
      return { hash: "sha256", dsaEncoding: "ieee-p1363" };
  }
}

function keyMatchesAlgorithm(jwk: Record<string, unknown>, alg: IdTokenAlgorithm): boolean {
  const kty = jwk["kty"];
  if (alg === "ES256") return kty === "EC" && jwk["crv"] === "P-256";
  return kty === "RSA";
}

function importVerificationKey(jwk: Record<string, unknown>): KeyObject | undefined {
  const use = jwk["use"];
  if (use !== undefined && use !== "sig") return undefined;
  const keyOps = jwk["key_ops"];
  if (Array.isArray(keyOps) && !keyOps.includes("verify")) return undefined;
  try {
    return createPublicKey({ key: jwk as never, format: "jwk" });
  } catch {
    return undefined;
  }
}

export class JwksCache {
  private readonly cache = new Map<string, CachedJwks>();
  private readonly inFlight = new Map<string, Promise<readonly Record<string, unknown>[]>>();
  private readonly fetchFn: typeof fetch;
  private readonly cacheTtlMs: number;
  private readonly minRefetchIntervalMs: number;
  private readonly maxBytes: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(options: Pick<
    IdTokenVerifierOptions,
    "fetchFn" | "cacheTtlMs" | "minRefetchIntervalMs" | "maxJwksBytes" | "timeoutMs" | "now"
  > = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.minRefetchIntervalMs = options.minRefetchIntervalMs ?? DEFAULT_MIN_REFETCH_MS;
    this.maxBytes = options.maxJwksBytes ?? DEFAULT_MAX_JWKS_BYTES;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  /** Drop every cached key set (credential rotation, account removal, shutdown). */
  clear(): void {
    this.cache.clear();
  }

  async getJwks(url: string, forceRefresh = false): Promise<readonly Record<string, unknown>[]> {
    const cached = this.cache.get(url);
    const now = this.now();
    if (!forceRefresh && cached !== undefined && now - cached.fetchedAt < this.cacheTtlMs) {
      return cached.keys;
    }
    if (cached !== undefined && now - cached.fetchedAt < this.minRefetchIntervalMs) {
      // Respect the refetch floor: a stream of unknown `kid` values must not
      // turn every verification attempt into a provider request.
      return cached.keys;
    }

    const existing = this.inFlight.get(url);
    if (existing !== undefined) return existing;

    const pending = this.fetchJwks(url).finally(() => {
      this.inFlight.delete(url);
    });
    this.inFlight.set(url, pending);
    return pending;
  }

  private async fetchJwks(url: string): Promise<readonly Record<string, unknown>[]> {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") {
      throw new AelvoError("PROVIDER_AUTH", "JWKS endpoint must use HTTPS");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchFn(url, {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new AelvoError("PROVIDER_AUTH", `JWKS fetch failed (HTTP ${response.status})`);
      }
      const lengthHeader = response.headers.get("content-length");
      if (lengthHeader !== null && Number(lengthHeader) > this.maxBytes) {
        throw new AelvoError("PROVIDER_AUTH", "JWKS response exceeds the size limit");
      }
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > this.maxBytes) {
        throw new AelvoError("PROVIDER_AUTH", "JWKS response exceeds the size limit");
      }
      let document: unknown;
      try {
        document = JSON.parse(text);
      } catch (error) {
        throw new AelvoError("PROVIDER_AUTH", "JWKS response is not valid JSON", { cause: error });
      }
      const keys = (document as JsonWebKeySet | null)?.keys;
      if (!Array.isArray(keys) || keys.length === 0 || keys.length > MAX_JWKS_KEYS) {
        throw new AelvoError("PROVIDER_AUTH", "JWKS response does not contain a usable key set");
      }
      const normalized = keys.filter(
        (key): key is Record<string, unknown> =>
          typeof key === "object" && key !== null && !Array.isArray(key),
      );
      if (normalized.length === 0) {
        throw new AelvoError("PROVIDER_AUTH", "JWKS response does not contain a usable key set");
      }
      this.cache.set(url, { keys: normalized, fetchedAt: this.now() });
      return normalized;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Verifier for one provider (one issuer family, one client id). Construct one
 * per configured provider; never share across audiences.
 */
export class IdTokenVerifier {
  private readonly algorithms: readonly IdTokenAlgorithm[];
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly clockSkewSeconds: number;
  private readonly maxTokenBytes: number;
  private readonly audience: string;
  private readonly clientId: string;
  private readonly issuers: ReadonlySet<string>;
  private readonly cache: JwksCache;

  constructor(private readonly options: IdTokenVerifierOptions) {
    if (!options.jwksUrl.startsWith("https://")) {
      throw new AelvoError("CONFIG_INVALID", "OIDC JWKS URL must use HTTPS");
    }
    if (options.issuers.length === 0) {
      throw new AelvoError("CONFIG_INVALID", "OIDC verifier requires at least one trusted issuer");
    }
    if (options.audience.trim().length === 0) {
      throw new AelvoError("CONFIG_INVALID", "OIDC verifier requires an expected audience");
    }
    this.algorithms = options.algorithms ?? DEFAULT_ALGORITHMS;
    if (this.algorithms.length === 0) {
      throw new AelvoError("CONFIG_INVALID", "OIDC verifier requires at least one allowed algorithm");
    }
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.clockSkewSeconds = options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
    this.maxTokenBytes = options.maxTokenBytes ?? DEFAULT_MAX_TOKEN_BYTES;
    this.audience = options.audience;
    this.clientId = options.clientId ?? options.audience;
    this.issuers = new Set(options.issuers);
    this.cache = new JwksCache({
      fetchFn: this.fetchFn,
      now: this.now,
      ...(options.cacheTtlMs === undefined ? {} : { cacheTtlMs: options.cacheTtlMs }),
      ...(options.minRefetchIntervalMs === undefined
        ? {}
        : { minRefetchIntervalMs: options.minRefetchIntervalMs }),
      ...(options.maxJwksBytes === undefined ? {} : { maxJwksBytes: options.maxJwksBytes }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
  }

  clearCache(): void {
    this.cache.clear();
  }

  /**
   * Verify structure, signature and every claim we rely on. Returns the claims
   * only after all checks pass.
   */
  async verify(token: string, expectations: { readonly nonce?: string } = {}): Promise<IdTokenClaims> {
    if (Buffer.byteLength(token, "utf8") > this.maxTokenBytes) {
      throw new AelvoError("PROVIDER_AUTH", "id_token exceeds the size limit");
    }
    const segments = token.split(".");
    if (segments.length !== 3 || segments.some((segment) => segment.length === 0)) {
      throw new AelvoError("PROVIDER_AUTH", "id_token is not a compact JWS");
    }
    const [encodedHeader, encodedPayload, encodedSignature] = segments as [string, string, string];

    const header = decodeJsonSegment(encodedHeader, "header");
    // Never let the token choose where its key comes from.
    for (const forbidden of ["jku", "jwk", "x5u", "x5c"]) {
      if (header[forbidden] !== undefined) {
        throw new AelvoError("PROVIDER_AUTH", `id_token header '${forbidden}' is not accepted`);
      }
    }
    if (header["crit"] !== undefined) {
      throw new AelvoError("PROVIDER_AUTH", "id_token uses unsupported critical headers");
    }
    if (typeof header["alg"] !== "string") {
      throw new AelvoError("PROVIDER_AUTH", "id_token header is missing 'alg'");
    }
    const alg = header["alg"];
    if (!this.algorithms.includes(alg as IdTokenAlgorithm)) {
      throw new AelvoError("PROVIDER_AUTH", `id_token algorithm '${alg}' is not allowed`);
    }
    const parsedHeader: ParsedHeader = {
      alg,
      ...(typeof header["kid"] === "string" ? { kid: header["kid"] } : {}),
    };

    const claims = decodeJsonSegment(encodedPayload, "payload");
    const signature = base64UrlDecode(encodedSignature);
    const signedInput = Buffer.from(`${encodedHeader}.${encodedPayload}`, "utf8");

    const key = await this.resolveKey(parsedHeader);
    const parameters = hashFor(parsedHeader.alg as IdTokenAlgorithm);
    let verified = false;
    try {
      verified = verifySignature(
        parameters.hash,
        signedInput,
        parameters.dsaEncoding === undefined
          ? {
              key,
              ...(parameters.padding === undefined
                ? {}
                : { padding: parameters.padding, saltLength: parameters.saltLength }),
            }
          : { key, dsaEncoding: parameters.dsaEncoding },
        signature,
      );
    } catch (error) {
      // A malformed signature must be a verification failure, not a crash.
      throw new AelvoError("PROVIDER_AUTH", "id_token signature is malformed", { cause: error });
    }
    if (!verified) {
      throw new AelvoError("PROVIDER_AUTH", "id_token signature verification failed");
    }

    return this.validateClaims(claims, expectations);
  }

  private async resolveKey(header: ParsedHeader): Promise<KeyObject> {
    const alg = header.alg as IdTokenAlgorithm;
    const select = (keys: readonly Record<string, unknown>[]): KeyObject | undefined => {
      const candidates = keys.filter(
        (key) =>
          (header.kid === undefined || key["kid"] === header.kid) &&
          keyMatchesAlgorithm(key, alg) &&
          (key["alg"] === undefined || key["alg"] === alg),
      );
      // Require an unambiguous key: either the kid or a single candidate.
      if (candidates.length !== 1) return undefined;
      return importVerificationKey(candidates[0]!);
    };

    const cached = select(await this.cache.getJwks(this.options.jwksUrl));
    if (cached !== undefined) return cached;

    // Unknown `kid` may be a provider key rotation: re-fetch at most once.
    const refreshed = select(await this.cache.getJwks(this.options.jwksUrl, true));
    if (refreshed !== undefined) return refreshed;

    throw new AelvoError("PROVIDER_AUTH", "No trusted JWKS key matches the id_token header");
  }

  private validateClaims(
    claims: Record<string, unknown>,
    expectations: { readonly nonce?: string },
  ): IdTokenClaims {
    const iss = claims["iss"];
    if (typeof iss !== "string" || !this.issuers.has(iss)) {
      throw new AelvoError("PROVIDER_AUTH", "id_token issuer is not trusted");
    }

    const subject = claims["sub"];
    if (typeof subject !== "string" || subject.trim().length === 0) {
      throw new AelvoError("PROVIDER_AUTH", "id_token is missing a subject");
    }

    const rawAudience = claims["aud"];
    const audience = Array.isArray(rawAudience)
      ? rawAudience.filter((value): value is string => typeof value === "string")
      : typeof rawAudience === "string"
        ? [rawAudience]
        : [];
    if (audience.length === 0 || !audience.includes(this.audience)) {
      throw new AelvoError("PROVIDER_AUTH", "id_token audience does not match this client");
    }

    const azp = claims["azp"];
    if (audience.length > 1) {
      if (typeof azp !== "string" || azp !== this.clientId) {
        throw new AelvoError("PROVIDER_AUTH", "id_token authorized party is missing or wrong");
      }
    } else if (azp !== undefined && (typeof azp !== "string" || azp !== this.clientId)) {
      throw new AelvoError("PROVIDER_AUTH", "id_token authorized party is wrong");
    }

    const nowSeconds = Math.floor(this.now() / 1_000);
    const skew = this.clockSkewSeconds;
    const exp = claims["exp"];
    if (typeof exp !== "number" || !Number.isFinite(exp)) {
      throw new AelvoError("PROVIDER_AUTH", "id_token is missing an expiry");
    }
    if (nowSeconds - skew >= exp) {
      throw new AelvoError("PROVIDER_AUTH", "id_token has expired");
    }
    const nbf = claims["nbf"];
    if (nbf !== undefined && (typeof nbf !== "number" || nowSeconds + skew < nbf)) {
      throw new AelvoError("PROVIDER_AUTH", "id_token is not valid yet");
    }
    const iat = claims["iat"];
    if (typeof iat !== "number" || !Number.isFinite(iat)) {
      throw new AelvoError("PROVIDER_AUTH", "id_token is missing an issued-at time");
    }
    if (iat > nowSeconds + skew) {
      throw new AelvoError("PROVIDER_AUTH", "id_token issued-at time is in the future");
    }

    const nonce = claims["nonce"];
    if (expectations.nonce !== undefined) {
      if (typeof nonce !== "string" || nonce !== expectations.nonce) {
        throw new AelvoError("PROVIDER_AUTH", "id_token nonce mismatch");
      }
    }

    const email = claims["email"];
    const emailVerified = claims["email_verified"];
    const name = claims["name"];
    const tid = claims["tid"];
    return {
      iss,
      sub: subject,
      aud: audience,
      ...(typeof azp === "string" ? { azp } : {}),
      exp,
      iat,
      ...(typeof nbf === "number" ? { nbf } : {}),
      ...(typeof nonce === "string" ? { nonce } : {}),
      ...(typeof email === "string" ? { email } : {}),
      ...(typeof emailVerified === "boolean" ? { emailVerified } : {}),
      ...(typeof name === "string" ? { name } : {}),
      ...(typeof tid === "string" ? { tid } : {}),
    };
  }
}
