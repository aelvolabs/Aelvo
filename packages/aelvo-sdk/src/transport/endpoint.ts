import { InvalidConfigError, InvalidRequestError } from "../errors/sdk-error.js";

export type EndpointTrustKind = "cloud_https" | "explicit_local_http" | "explicit_trusted_http";

export type DestinationPolicyHook = (
  url: URL,
  trustKind: EndpointTrustKind,
) => void | Promise<void>;

export interface TrustedEndpointOptions {
  readonly baseUrl: string;
  readonly trustKind?: EndpointTrustKind;
  readonly allowInsecureLocalHttp?: boolean;
  readonly allowPlainHttpForPrivateLan?: boolean;
  readonly destinationPolicy?: DestinationPolicyHook;
}

export interface NormalizedEndpoint {
  readonly baseUrl: string;
  readonly origin: string;
  readonly protocol: "https:" | "http:";
  readonly trustKind: EndpointTrustKind;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

const FORBIDDEN_EXTENSION_KEYS = new Set([
  "baseurl",
  "base_url",
  "base-url",
  "endpoint",
  "url",
  "host",
  "origin",
  "apikey",
  "api_key",
  "api-key",
  "x-api-key",
  "x-goog-api-key",
  "authorization",
  "proxy-authorization",
  "token",
  "access_token",
  "accesstoken",
  "refresh_token",
  "refreshtoken",
  "secret",
  "bearer",
  "headers",
  "credentials",
  "cookie",
  "set-cookie",
  "proxy",
  "dispatcher",
  "agent",
  "rejectunauthorized",
]);

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return LOOPBACK_HOSTS.has(lower) || lower.endsWith(".localhost");
}

/**
 * Validates and binds an explicitly configured provider endpoint.
 * Rejects embedded URL credentials, unsupported schemes, and unconfigured HTTP.
 */
export async function validateTrustedEndpoint(
  options: TrustedEndpointOptions,
  providerId?: string,
): Promise<NormalizedEndpoint> {
  let parsed: URL;
  try {
    parsed = new URL(options.baseUrl);
  } catch (cause) {
    throw new InvalidConfigError(`Invalid endpoint URL for provider "${providerId ?? "unknown"}"`, {
      ...(providerId === undefined ? {} : { providerId }),
      cause,
    });
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new InvalidConfigError("Endpoint URL must not contain embedded username or password", {
      ...(providerId === undefined ? {} : { providerId }),
    });
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new InvalidConfigError(
      `Unsupported endpoint protocol "${parsed.protocol}"; only https: and explicit local http: are allowed`,
      { ...(providerId === undefined ? {} : { providerId }) },
    );
  }

  let resolvedTrust: EndpointTrustKind;
  if (parsed.protocol === "https:") {
    resolvedTrust = options.trustKind ?? "cloud_https";
  } else {
    const isLoopback = isLoopbackHostname(parsed.hostname);
    if (isLoopback && (options.allowInsecureLocalHttp === true || options.trustKind === "explicit_local_http")) {
      resolvedTrust = "explicit_local_http";
    } else if (options.allowPlainHttpForPrivateLan === true && options.trustKind === "explicit_trusted_http") {
      resolvedTrust = "explicit_trusted_http";
    } else {
      throw new InvalidConfigError(
        `Plaintext HTTP endpoint "${parsed.origin}" is not permitted without explicit local/trusted HTTP opt-in`,
        { ...(providerId === undefined ? {} : { providerId }) },
      );
    }
  }

  if (options.destinationPolicy !== undefined) {
    await options.destinationPolicy(new URL(parsed.toString()), resolvedTrust);
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const normalizedBase = `${parsed.origin}${cleanPath}`;

  return {
    baseUrl: normalizedBase,
    origin: parsed.origin,
    protocol: parsed.protocol,
    trustKind: resolvedTrust,
  };
}

/**
 * Resolves a relative API path against a bound endpoint, guaranteeing the
 * resulting URL stays strictly on the same origin and never downgrades HTTPS.
 */
export function resolveEndpointPath(
  endpoint: NormalizedEndpoint,
  relativePath: string,
): URL {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(relativePath) || relativePath.startsWith("//")) {
    throw new InvalidRequestError("Relative provider path must not specify scheme or authority", {
      stage: "validation",
    });
  }
  const baseUrlObj = new URL(endpoint.baseUrl);
  const cleanRel = relativePath.startsWith("/") ? relativePath : `/${relativePath}`;
  const target = new URL(`${endpoint.baseUrl}${cleanRel}`);
  if (target.origin !== endpoint.origin) {
    throw new InvalidRequestError("Resolved URL escaped configured endpoint origin", {
      stage: "validation",
    });
  }
  const basePathPrefix = baseUrlObj.pathname.endsWith("/")
    ? baseUrlObj.pathname
    : `${baseUrlObj.pathname}/`;
  if (
    baseUrlObj.pathname !== "/" &&
    target.pathname !== baseUrlObj.pathname &&
    !target.pathname.startsWith(basePathPrefix)
  ) {
    throw new InvalidRequestError("Resolved URL escaped configured endpoint base path", {
      stage: "validation",
    });
  }
  if (endpoint.protocol === "https:" && target.protocol !== "https:") {
    throw new InvalidRequestError("Silent HTTPS to HTTP downgrade is forbidden", {
      stage: "validation",
    });
  }
  return target;
}

function scanExtensions(value: unknown, providerId: string | undefined, depth: number): void {
  if (depth > 10 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) {
      scanExtensions(item, providerId, depth + 1);
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_EXTENSION_KEYS.has(key.toLowerCase())) {
      throw new InvalidRequestError(
        `Extension field "${key}" cannot override credentials, headers, or endpoint configuration`,
        {
          ...(providerId === undefined ? {} : { providerId }),
          stage: "validation",
        },
      );
    }
    scanExtensions(obj[key], providerId, depth + 1);
  }
}

/**
 * Rejects per-request provider extension fields (including nested objects/arrays
 * and header/key variants) that attempt to override credentials, endpoints, or
 * security-sensitive transport configuration.
 */
export function assertSafeExtensions(
  extensions: Readonly<Record<string, unknown>> | undefined,
  providerId?: string,
): void {
  if (extensions === undefined) return;
  scanExtensions(extensions, providerId, 0);
}
