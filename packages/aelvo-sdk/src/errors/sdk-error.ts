import { inspect } from "node:util";
import type { FailureStage } from "../contracts/telemetry.js";
import { redactSecrets, sanitizeErrorDetails } from "./redaction.js";

export type SdkErrorCode =
  | "AUTHENTICATION_ERROR"
  | "AUTHORIZATION_ERROR"
  | "INVALID_CONFIG"
  | "INVALID_REQUEST"
  | "UNKNOWN_PROVIDER"
  | "UNSUPPORTED_CAPABILITY"
  | "UNSUPPORTED_OPERATION"
  | "UNSUPPORTED_MODEL"
  | "MODEL_UNAVAILABLE"
  | "RATE_LIMITED"
  | "QUOTA_EXHAUSTED"
  | "BILLING_ERROR"
  | "CONTEXT_LENGTH_EXCEEDED"
  | "CONTENT_FILTERED"
  | "CONNECTION_ERROR"
  | "TIMEOUT"
  | "CANCELLED"
  | "INVALID_PROTOCOL_RESPONSE"
  | "RESPONSE_SIZE_EXCEEDED"
  | "LOCAL_SERVER_UNAVAILABLE"
  | "LOCAL_MODEL_UNAVAILABLE"
  | "RESOURCE_EXHAUSTED";

export interface SdkErrorOptions {
  readonly providerId?: string;
  readonly httpStatus?: number;
  readonly providerErrorCode?: string;
  readonly requestId?: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly retryAfterMs?: number;
  readonly stage: FailureStage;
  readonly retryable?: boolean;
  readonly cause?: unknown;
  readonly extraSecrets?: readonly string[];
}

function safeCause(cause: unknown, extraSecrets: readonly string[]): unknown {
  if (cause === undefined) return undefined;
  if (cause instanceof AelvoSdkError) {
    if (extraSecrets.length === 0) return cause;
    const sanitized = new Error(redactSecrets(cause.message, extraSecrets));
    sanitized.name = cause.name;
    return sanitized;
  }
  if (cause instanceof Error) {
    const sanitized = new Error(redactSecrets(cause.message, extraSecrets));
    sanitized.name = cause.name;
    return sanitized;
  }
  return sanitizeErrorDetails(cause, extraSecrets);
}

export class AelvoSdkError extends Error {
  readonly code: SdkErrorCode;
  readonly providerId: string | undefined;
  readonly httpStatus: number | undefined;
  readonly providerErrorCode: string | undefined;
  readonly requestId: string | undefined;
  readonly details: Readonly<Record<string, unknown>>;
  readonly retryAfterMs: number | undefined;
  readonly stage: FailureStage;
  readonly retryable: boolean;

  constructor(code: SdkErrorCode, message: string, options: SdkErrorOptions) {
    const secrets = options.extraSecrets ?? [];
    const safeMsg = redactSecrets(message, secrets);
    const cleanedCause = safeCause(options.cause, secrets);
    super(safeMsg, cleanedCause === undefined ? undefined : { cause: cleanedCause });
    this.name = new.target.name;
    this.code = code;
    this.providerId = options.providerId;
    this.httpStatus = options.httpStatus;
    this.providerErrorCode = options.providerErrorCode;
    this.requestId = options.requestId;
    this.details = (sanitizeErrorDetails(options.details ?? {}, secrets) as Record<string, unknown>) ?? {};
    this.retryAfterMs = options.retryAfterMs;
    this.stage = options.stage;
    this.retryable = options.retryable ?? false;
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      providerId: this.providerId,
      httpStatus: this.httpStatus,
      providerErrorCode: this.providerErrorCode,
      requestId: this.requestId,
      retryAfterMs: this.retryAfterMs,
      stage: this.stage,
      retryable: this.retryable,
      details: this.details,
    };
  }

  [inspect.custom](): string {
    return `${this.name}(${this.code}): ${this.message}`;
  }
}

export class AuthenticationError extends AelvoSdkError {
  constructor(message: string, options: SdkErrorOptions) {
    super("AUTHENTICATION_ERROR", message, { ...options, retryable: false });
  }
}

export class AuthorizationError extends AelvoSdkError {
  constructor(message: string, options: SdkErrorOptions) {
    super("AUTHORIZATION_ERROR", message, { ...options, retryable: false });
  }
}

export class InvalidConfigError extends AelvoSdkError {
  constructor(message: string, options: Omit<SdkErrorOptions, "stage"> & { stage?: FailureStage }) {
    super("INVALID_CONFIG", message, { ...options, stage: options.stage ?? "config", retryable: false });
  }
}

export class InvalidRequestError extends AelvoSdkError {
  constructor(message: string, options: Omit<SdkErrorOptions, "stage"> & { stage?: FailureStage }) {
    super("INVALID_REQUEST", message, { ...options, stage: options.stage ?? "validation", retryable: false });
  }
}

export class UnknownProviderError extends AelvoSdkError {
  constructor(providerId: string, stage: FailureStage = "config") {
    super("UNKNOWN_PROVIDER", `Provider "${providerId}" is not registered`, {
      providerId,
      stage,
      retryable: false,
    });
  }
}

export class UnsupportedCapabilityError extends AelvoSdkError {
  constructor(message: string, options: Omit<SdkErrorOptions, "stage"> & { stage?: FailureStage }) {
    super("UNSUPPORTED_CAPABILITY", message, {
      ...options,
      stage: options.stage ?? "capability",
      retryable: false,
    });
  }
}

export class UnsupportedOperationError extends AelvoSdkError {
  constructor(message: string, options: Omit<SdkErrorOptions, "stage"> & { stage?: FailureStage }) {
    super("UNSUPPORTED_OPERATION", message, {
      ...options,
      stage: options.stage ?? "capability",
      retryable: false,
    });
  }
}

export class UnsupportedModelError extends AelvoSdkError {
  constructor(message: string, options: SdkErrorOptions) {
    super("UNSUPPORTED_MODEL", message, { ...options, retryable: false });
  }
}

export class ModelUnavailableError extends AelvoSdkError {
  constructor(message: string, options: SdkErrorOptions) {
    super("MODEL_UNAVAILABLE", message, options);
  }
}

export class RateLimitError extends AelvoSdkError {
  constructor(message: string, options: SdkErrorOptions) {
    super("RATE_LIMITED", message, { ...options, retryable: options.retryable ?? true });
  }
}

export class QuotaExhaustedError extends AelvoSdkError {
  constructor(message: string, options: SdkErrorOptions) {
    super("QUOTA_EXHAUSTED", message, { ...options, retryable: false });
  }
}

export class BillingError extends AelvoSdkError {
  constructor(message: string, options: SdkErrorOptions) {
    super("BILLING_ERROR", message, { ...options, retryable: false });
  }
}

export class ContextLengthError extends AelvoSdkError {
  constructor(message: string, options: SdkErrorOptions) {
    super("CONTEXT_LENGTH_EXCEEDED", message, { ...options, retryable: false });
  }
}

export class ContentFilterError extends AelvoSdkError {
  constructor(message: string, options: SdkErrorOptions) {
    super("CONTENT_FILTERED", message, { ...options, retryable: false });
  }
}

export class ConnectionError extends AelvoSdkError {
  constructor(message: string, options: SdkErrorOptions) {
    super("CONNECTION_ERROR", message, { ...options, retryable: options.retryable ?? true });
  }
}

export class TimeoutError extends AelvoSdkError {
  constructor(message: string, options: SdkErrorOptions) {
    super("TIMEOUT", message, { ...options, retryable: options.retryable ?? true });
  }
}

export class CancellationError extends AelvoSdkError {
  constructor(message = "Operation was cancelled", options: Omit<SdkErrorOptions, "stage"> & { stage?: FailureStage } = {}) {
    super("CANCELLED", message, { ...options, stage: options.stage ?? "cancellation", retryable: false });
  }
}

export class InvalidProtocolResponseError extends AelvoSdkError {
  constructor(message: string, options: SdkErrorOptions) {
    super("INVALID_PROTOCOL_RESPONSE", message, { ...options, retryable: false });
  }
}

export class ResponseSizeError extends AelvoSdkError {
  constructor(message: string, options: SdkErrorOptions) {
    super("RESPONSE_SIZE_EXCEEDED", message, { ...options, retryable: false });
  }
}

export class LocalServerUnavailableError extends AelvoSdkError {
  constructor(message: string, options: SdkErrorOptions) {
    super("LOCAL_SERVER_UNAVAILABLE", message, { ...options, retryable: options.retryable ?? true });
  }
}

export class LocalModelUnavailableError extends AelvoSdkError {
  constructor(message: string, options: SdkErrorOptions) {
    super("LOCAL_MODEL_UNAVAILABLE", message, { ...options, retryable: false });
  }
}

export class ResourceExhaustedError extends AelvoSdkError {
  constructor(message: string, options: SdkErrorOptions) {
    super("RESOURCE_EXHAUSTED", message, options);
  }
}

export interface UnwrappedHttpDetails {
  readonly status?: number;
  readonly message: string;
  readonly providerErrorCode?: string;
}

/**
 * Unwraps nested retry-wrapper errors (such as legacy SDKs that wrap an inner
 * HTTP 429/5xx payload inside a generic "Retryable HTTP Error" message) so
 * status codes, provider error codes, and retry hints are preserved.
 */
export function unwrapNestedErrorInfo(error: unknown): UnwrappedHttpDetails {
  let current: unknown = error;
  let status: number | undefined;
  let providerErrorCode: string | undefined;
  const messages: string[] = [];
  const seen = new Set<unknown>();

  for (let depth = 0; depth < 6 && current !== undefined && current !== null; depth++) {
    if (typeof current === "object") {
      if (seen.has(current)) break;
      seen.add(current);
      const record = current as Record<string, unknown>;
      if (status === undefined && typeof record["status"] === "number") {
        status = record["status"];
      }
      if (status === undefined && typeof record["statusCode"] === "number") {
        status = record["statusCode"];
      }
      if (providerErrorCode === undefined && typeof record["code"] === "string") {
        providerErrorCode = record["code"];
      }
      if (typeof record["message"] === "string" && record["message"].length > 0) {
        messages.push(record["message"]);
      }
      if (record["response"] && typeof record["response"] === "object") {
        const resp = record["response"] as Record<string, unknown>;
        if (status === undefined && typeof resp["status"] === "number") {
          status = resp["status"];
        }
      }
      current = record["cause"] ?? record["error"];
    } else {
      messages.push(String(current));
      break;
    }
  }

  const combined = messages.join(" | ");
  if (status === undefined) {
    const match = /\b(?:HTTP\s*)?(400|401|402|403|404|408|409|413|422|429|500|502|503|504)\b/i.exec(combined);
    if (match?.[1]) status = Number(match[1]);
  }

  return {
    ...(status === undefined ? {} : { status }),
    ...(providerErrorCode === undefined ? {} : { providerErrorCode }),
    message: combined || "Unknown error",
  };
}

export function classifyHttpFailure(params: {
  readonly providerId: string;
  readonly status: number;
  readonly message: string;
  readonly providerErrorCode?: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly stage?: FailureStage;
  readonly extraSecrets?: readonly string[];
}): AelvoSdkError {
  const { providerId, status, message, providerErrorCode, requestId, retryAfterMs, extraSecrets } = params;
  const stage: FailureStage = params.stage ?? "response";
  const lower = message.toLowerCase();
  const base: SdkErrorOptions = {
    providerId,
    httpStatus: status,
    stage,
    ...(providerErrorCode === undefined ? {} : { providerErrorCode }),
    ...(requestId === undefined ? {} : { requestId }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(extraSecrets === undefined ? {} : { extraSecrets }),
  };

  // Preserve quota/billing precedence over HTTP 429 (fixes archive ErrorAdapter ordering bug)
  if (status === 402 || /billing|payment required|credit balance|spend limit/.test(lower)) {
    return new BillingError(message, base);
  }
  if (/insufficient_quota|quota_exceeded|quota exceeded|exceeded your current quota/.test(lower)) {
    return new QuotaExhaustedError(message, base);
  }
  if (status === 401 || /invalid[_ ]api[_ ]key|unauthorized|authentication/.test(lower)) {
    return new AuthenticationError(message, base);
  }
  if (status === 403 || /forbidden|permission denied/.test(lower)) {
    return new AuthorizationError(message, base);
  }
  if (status === 429 || /rate[_ ]limit|too many requests|resource_exhausted/.test(lower)) {
    return new RateLimitError(message, { ...base, retryable: true });
  }
  if (/context[_ ]length|maximum context|too many tokens|prompt is too long/.test(lower)) {
    return new ContextLengthError(message, base);
  }
  if (/content[_ ]filter|safety|blocked|policy violation/.test(lower)) {
    return new ContentFilterError(message, base);
  }
  if (status === 404 || /model[_ ]not[_ ]found|does not exist/.test(lower)) {
    return new UnsupportedModelError(message, base);
  }
  if (status === 408 || status === 504) {
    return new TimeoutError(message, { ...base, retryable: true });
  }
  if (status >= 500) {
    return new ModelUnavailableError(message, { ...base, retryable: true });
  }
  return new InvalidRequestError(message, base);
}
