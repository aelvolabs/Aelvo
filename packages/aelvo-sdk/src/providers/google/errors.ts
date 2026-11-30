import {
  AelvoSdkError,
  AuthenticationError,
  AuthorizationError,
  BillingError,
  ContentFilterError,
  ContextLengthError,
  InvalidProtocolResponseError,
  InvalidRequestError,
  ModelUnavailableError,
  QuotaExhaustedError,
  RateLimitError,
  TimeoutError,
  UnsupportedModelError,
  classifyHttpFailure,
  unwrapNestedErrorInfo,
} from "../../errors/sdk-error.js";
import type { FailureStage } from "../../contracts/telemetry.js";
import type { GeminiErrorPayload } from "./protocol.js";

function extractRpcReasons(payload: GeminiErrorPayload): string[] {
  const details = payload.error?.details;
  if (!Array.isArray(details)) return [];
  const reasons: string[] = [];
  for (const item of details) {
    if (typeof item["reason"] === "string") reasons.push(item["reason"]);
    if (typeof item["@type"] === "string") reasons.push(item["@type"]);
    if (Array.isArray(item["violations"])) {
      for (const v of item["violations"]) {
        if (v && typeof v === "object" && typeof (v as Record<string, unknown>)["quotaId"] === "string") {
          reasons.push(String((v as Record<string, unknown>)["quotaId"]));
        }
      }
    }
  }
  return reasons;
}

/**
 * Normalizes Google Gemini REST API error payloads and HTTP failures while
 * distinguishing transient RPM/TPM rate limits from permanent quota/billing exhaustion.
 */
export function normalizeGoogleApiError(params: {
  readonly status: number;
  readonly rawBody: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly stage?: FailureStage;
  readonly extraSecrets?: readonly string[];
}): AelvoSdkError {
  const stage: FailureStage = params.stage ?? "response";
  let parsed: GeminiErrorPayload | undefined;
  try {
    if (params.rawBody.trim().startsWith("{")) {
      parsed = JSON.parse(params.rawBody) as GeminiErrorPayload;
    }
  } catch {
    // Non-JSON error body handled below
  }

  const message = parsed?.error?.message ?? (params.rawBody || `Google API HTTP ${params.status}`);
  const rpcStatus = parsed?.error?.status;
  const reasons = parsed ? extractRpcReasons(parsed) : [];
  const combined = `${message} ${rpcStatus ?? ""} ${reasons.join(" ")}`.toLowerCase();

  const base = {
    providerId: "google",
    httpStatus: params.status,
    ...(rpcStatus === undefined ? {} : { providerErrorCode: rpcStatus }),
    ...(params.requestId === undefined ? {} : { requestId: params.requestId }),
    ...(params.retryAfterMs === undefined ? {} : { retryAfterMs: params.retryAfterMs }),
    stage,
    ...(reasons.length === 0 ? {} : { details: { rpcReasons: reasons } }),
    ...(params.extraSecrets === undefined ? {} : { extraSecrets: params.extraSecrets }),
  };

  if (/billing|account.*disabled|payment/.test(combined) || params.status === 402) {
    return new BillingError(message, base);
  }
  if (
    /api_key_invalid|invalid api key|api key not valid/.test(combined) ||
    params.status === 401
  ) {
    return new AuthenticationError(message, base);
  }
  if (/permission_denied|api_key_service_blocked/.test(combined) || params.status === 403) {
    return new AuthorizationError(message, base);
  }
  if (
    /quota_exhausted|insufficient_quota|free_tier_.*limit.*0|limit:\s*0\b|billing.*required/.test(
      combined,
    )
  ) {
    return new QuotaExhaustedError(message, base);
  }
  if (
    params.status === 429 ||
    rpcStatus === "RESOURCE_EXHAUSTED" ||
    /rate_limit|too many requests|requests per minute|tokens per minute/.test(combined)
  ) {
    return new RateLimitError(message, { ...base, retryable: true });
  }
  if (/context|token.*limit|exceeds the maximum number of tokens|input.*too long/.test(combined)) {
    return new ContextLengthError(message, base);
  }
  if (/safety|blocked|prohibited/.test(combined)) {
    return new ContentFilterError(message, base);
  }
  if (params.status === 404 || rpcStatus === "NOT_FOUND") {
    return new UnsupportedModelError(message, base);
  }
  if (params.status === 408 || params.status === 504 || rpcStatus === "DEADLINE_EXCEEDED") {
    return new TimeoutError(message, { ...base, retryable: true });
  }
  if (params.status >= 500 || rpcStatus === "UNAVAILABLE" || rpcStatus === "INTERNAL") {
    return new ModelUnavailableError(message, { ...base, retryable: true });
  }
  if (params.status === 400 || rpcStatus === "INVALID_ARGUMENT") {
    return new InvalidRequestError(message, base);
  }

  return classifyHttpFailure({
    providerId: "google",
    status: params.status,
    message,
    ...(rpcStatus === undefined ? {} : { providerErrorCode: rpcStatus }),
    ...(params.requestId === undefined ? {} : { requestId: params.requestId }),
    ...(params.retryAfterMs === undefined ? {} : { retryAfterMs: params.retryAfterMs }),
    stage,
    ...(params.extraSecrets === undefined ? {} : { extraSecrets: params.extraSecrets }),
  });
}

export function normalizeThrownGoogleError(
  err: unknown,
  extraSecrets?: readonly string[],
): AelvoSdkError {
  if (err instanceof AelvoSdkError) return err;
  const info = unwrapNestedErrorInfo(err);
  if (info.status !== undefined) {
    return normalizeGoogleApiError({
      status: info.status,
      rawBody: info.message,
      ...(extraSecrets === undefined ? {} : { extraSecrets }),
    });
  }
  return new InvalidProtocolResponseError(info.message, {
    providerId: "google",
    stage: "response",
    cause: err,
    ...(extraSecrets === undefined ? {} : { extraSecrets }),
  });
}
