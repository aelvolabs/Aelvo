const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_GOOGLE_KEY]"],
  [/AQ\.[0-9A-Za-z_-]{20,}/g, "[REDACTED_GOOGLE_AUTH_KEY]"],
  [/sk-ant-[A-Za-z0-9_-]{12,}/g, "[REDACTED_ANTHROPIC_KEY]"],
  [/sk-proj-[A-Za-z0-9_-]{12,}/g, "[REDACTED_OPENAI_KEY]"],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_SECRET_KEY]"],
  [/\bgsk_[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_GROQ_KEY]"],
  [/\bxai-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_XAI_KEY]"],
  [/\bpplx-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_PERPLEXITY_KEY]"],
  [/\bhf_[A-Za-z0-9]{16,}\b/g, "[REDACTED_HF_TOKEN]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED_TOKEN]"],
  [/([?&;](?:key|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|secret|token)=)[^&#\s]+/gi, "$1[REDACTED]"],
];

const SENSITIVE_KEY_NAME = /^(?:api[-_]?key|authorization|proxy-authorization|x-api-key|x-goog-api-key|x-auth-token|x-amz-security-token|token|access[-_]?token|refresh[-_]?token|session[-_]?token|secret|secret[-_]?access[-_]?key|password|client[-_]?secret|private[-_]?key|signature|cookie|set-cookie)$/i;

export function redactSecrets(input: string, extraSecrets: readonly string[] = []): string {
  let out = input;
  for (const secret of extraSecrets) {
    if (secret.length >= 6) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function sanitizeErrorDetails(
  value: unknown,
  extraSecrets: readonly string[] = [],
  depth = 0,
): unknown {
  if (depth > 5) return "[TRUNCATED]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactSecrets(value, extraSecrets);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeErrorDetails(item, extraSecrets, depth + 1));
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSecrets(value.message, extraSecrets),
    };
  }
  if (typeof value === "object") {
    const clean: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_NAME.test(key)) {
        clean[key] = "[REDACTED]";
      } else {
        clean[key] = sanitizeErrorDetails(entry, extraSecrets, depth + 1);
      }
    }
    return clean;
  }
  return String(value);
}

export function sanitizeHeadersForLog(
  headers: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = SENSITIVE_KEY_NAME.test(k) ? "[REDACTED]" : redactSecrets(v);
  }
  return out;
}
